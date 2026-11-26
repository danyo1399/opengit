import { describe, expect, it } from 'vitest'
import { adfToMarkdown } from '../src/shared/adf'
import { OWN_OPEN_WORK_ITEMS, commentCreateArgs, commentListArgs, createArgs, numberOf, searchArgs, viewArgs, workItemQuery } from '../src/shared/jira'
import { createdKey, failure, isWorkItemKey, parseComments, parseItems, siteOf, toIssue, toIssueDetails } from '../src/main/jira'

describe('workItemQuery', () => {
  it('asks for the signed-in user’s own open work items when nothing is typed', () => {
    expect(workItemQuery('')).toBe(OWN_OPEN_WORK_ITEMS)
    expect(workItemQuery('   ')).toBe(OWN_OPEN_WORK_ITEMS)
  })

  it('is JQL where it is written as JQL, ordered by change unless it says how', () => {
    expect(workItemQuery('project = TEAM')).toBe('project = TEAM ORDER BY updated DESC')
    expect(workItemQuery('status = "In Progress" AND assignee = currentUser()')).toBe('status = "In Progress" AND assignee = currentUser() ORDER BY updated DESC')
    expect(workItemQuery('project = X ORDER BY created ASC')).toBe('project = X ORDER BY created ASC')
  })

  it('looks for other words in the summaries', () => {
    expect(workItemQuery('login fails')).toBe('text ~ "login" AND text ~ "fails" ORDER BY updated DESC')
    // A quote inside a word is escaped, as JQL writes one.
    expect(workItemQuery('say "hi"')).toBe('text ~ "say" AND text ~ "\\"hi\\"" ORDER BY updated DESC')
  })
})

describe('what is asked of acli, as its reference documents it', () => {
  it('searches by JQL, a limit and JSON', () => {
    expect(searchArgs('project = TEAM')).toEqual(['jira', 'workitem', 'search', '--jql', 'project = TEAM', '--limit', '50', '--json'])
  })

  it('views one by its key, lists and adds its comments, and makes one in a project and of a type', () => {
    expect(viewArgs('TEAM-123')).toEqual(['jira', 'workitem', 'view', 'TEAM-123', '--json'])
    expect(commentListArgs('TEAM-123')).toEqual(['jira', 'workitem', 'comment', 'list', '--key', 'TEAM-123', '--json'])
    expect(commentCreateArgs('TEAM-123', 'Same here.')).toEqual(['jira', 'workitem', 'comment', 'create', '--key', 'TEAM-123', '--body', 'Same here.', '--json'])
    expect(createArgs({ project: 'TEAM', type: 'Task', title: 'Nothing works', body: 'It does not.' })).toEqual([
      'jira',
      'workitem',
      'create',
      '--project',
      'TEAM',
      '--type',
      'Task',
      '--summary',
      'Nothing works',
      '--description',
      'It does not.',
      '--json',
    ])
  })

  it('reads the number in a key', () => {
    expect(numberOf('TEAM-123')).toBe(123)
    expect(numberOf('TEAM')).toBe(0)
    expect(isWorkItemKey('TEAM-123')).toBe(true)
    expect(isWorkItemKey('team 1')).toBe(false)
    expect(isWorkItemKey('TEAM-')).toBe(false)
  })
})

const said = (text: string, marks?: { type: string; attrs?: Record<string, unknown> }[]): Record<string, unknown> => ({ type: 'text', text, ...(marks ? { marks } : {}) })
const paragraph = (...content: unknown[]): Record<string, unknown> => ({ type: 'paragraph', content })
const doc = (...content: unknown[]): Record<string, unknown> => ({ type: 'doc', version: 1, content })
const item = (...content: unknown[]): Record<string, unknown> => ({ type: 'listItem', content })

describe('adfToMarkdown', () => {
  it('reads a paragraph with its marks, and a line broken in it', () => {
    const emphasized = paragraph(said('a', [{ type: 'em' }]), said(' '), said('b', [{ type: 'code' }]), said(' '), said('c', [{ type: 'strike' }]), { type: 'hardBreak' }, said('next line'))
    expect(adfToMarkdown(doc(paragraph(said('It does not '), said('work', [{ type: 'strong' }]), said(' at all.'))))).toBe('It does not **work** at all.')
    expect(adfToMarkdown(doc(emphasized))).toBe('*a* `b` ~~c~~\nnext line')
  })

  it('reads a link that is of its own, a mention and a card as their text, and a link that is not of its own as its text alone', () => {
    const link = { type: 'link', attrs: { href: 'https://example.com/a?x=1&y=2' } }
    const relative = { type: 'link', attrs: { href: '/browse/TEAM-1' } }
    expect(adfToMarkdown(doc(paragraph(said('the doc', [link]))))).toBe('[the doc](https://example.com/a?x=1&y=2)')
    expect(adfToMarkdown(doc(paragraph({ type: 'mention', attrs: { id: 'u1', text: '@Ada Lovelace' } }, said(' and '), { type: 'inlineCard', attrs: { url: 'https://example.com/card' } })))).toBe(
      '@Ada Lovelace and https://example.com/card',
    )
    expect(adfToMarkdown(doc(paragraph(said('relative', [relative]))))).toBe('relative')
  })

  it('reads headings, lists in lists, an ordered list from where it starts, and a list of tasks', () => {
    const inner = { type: 'bulletList', content: [item(paragraph(said('one'))), item(paragraph(said('two')))] }
    const outer = { type: 'bulletList', content: [item(paragraph(said('First')), inner, paragraph(said('More of it'))), item(paragraph(said('Second')))] }
    const ordered = { type: 'orderedList', attrs: { order: 3 }, content: [item(paragraph(said('third'))), item(paragraph(said('fourth')))] }
    const task = (state: string, title: string): Record<string, unknown> => ({ type: 'taskItem', attrs: { state }, content: [paragraph(said(title))] })
    const tasks = { type: 'taskList', content: [task('DONE', 'done thing'), task('TODO', 'to do')] }
    const heading = { type: 'heading', attrs: { level: 2 }, content: [said('Steps')] }
    expect(adfToMarkdown(doc(heading, outer, ordered, tasks))).toBe(['## Steps', '- First\n  - one\n  - two\n\n  More of it\n- Second', '3. third\n4. fourth', '- [x] done thing\n- [ ] to do'].join('\n\n'))
  })

  it('reads code, quotes, panels, rules and expands', () => {
    const code = { type: 'codeBlock', attrs: { language: 'java' }, content: [said('System.out.println(1);')] }
    expect(adfToMarkdown(doc(code))).toBe('```java\nSystem.out.println(1);\n```')
    expect(adfToMarkdown(doc({ type: 'blockquote', content: [paragraph(said('Said so.'))] }))).toBe('> Said so.')
    expect(adfToMarkdown(doc({ type: 'panel', attrs: { panelType: 'info' }, content: [paragraph(said('Mind this.'))] }))).toBe('> **Info**\n>\n> Mind this.')
    const expand = { type: 'expand', attrs: { title: 'Details' }, content: [paragraph(said('In here.'))] }
    expect(adfToMarkdown(doc(paragraph(said('Before')), { type: 'rule' }, expand))).toBe('Before\n\n---\n\n**Details**\n\nIn here.')
  })

  it('reads a table, with the header row Markdown needs', () => {
    const cell = (...content: unknown[]): Record<string, unknown> => ({ type: 'tableCell', content })
    const row = (...content: unknown[]): Record<string, unknown> => ({ type: 'tableRow', content })
    const table = { type: 'table', content: [row(cell(paragraph(said('a'))), cell(paragraph(said('b')))), row(cell(paragraph(said('c|d'))), cell(paragraph(said('e'))))] }
    expect(adfToMarkdown(doc(table))).toBe('| a | b |\n| --- | --- |\n| c\\|d | e |')
  })

  it('shows of an attachment only what it says of itself, and gives back what is not a document as it is', () => {
    const media = { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'm1', alt: 'Diagram' } }] }
    expect(adfToMarkdown(doc(paragraph(said('Shot:')), media))).toBe('Shot:\n\nDiagram')
    expect(adfToMarkdown('Plain text, as an older Jira keeps it')).toBe('Plain text, as an older Jira keeps it')
    expect(adfToMarkdown({ type: 'text', text: 'x' })).toBe('x')
    expect(adfToMarkdown(null)).toBe('')
    expect(adfToMarkdown({ type: 'doc', content: null })).toBe('')
  })
})

describe('what acli answers', () => {
  const SITE = 'https://acme.atlassian.net'
  const linus = { displayName: 'Linus T', avatarUrls: { '48x48': 'https://avatar/linus.png' } }
  const work = {
    key: 'TEAM-123',
    id: '45678',
    self: `${SITE}/rest/api/3/issue/45678`,
    fields: {
      summary: 'Nothing works',
      status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      creator: linus,
      assignee: { displayName: 'Ada Lovelace' },
      labels: ['bug', 'ui'],
      created: '2026-11-01T09:00:00.000+0000',
      updated: '2026-11-20T10:00:00.000+0000',
      description: { type: 'doc', content: [paragraph(said('It does not '), said('work', [{ type: 'strong' }]))] },
    },
  }

  it('finds the work items wherever in an answer they are, and says so where an answer holds none as the REST API has them', () => {
    expect(parseItems(JSON.stringify([work, { key: 'TEAM-124' }])).map((found) => found.key)).toEqual(['TEAM-123', 'TEAM-124'])
    expect(parseItems(JSON.stringify({ issues: [work], total: 1, startAt: 0 })).map((found) => found.key)).toEqual(['TEAM-123'])
    expect(parseItems(JSON.stringify({ values: [work] })).map((found) => found.key)).toEqual(['TEAM-123'])
    expect(parseItems('\uFEFF[{"key":"TEAM-1"},"not an item"]')).toHaveLength(1)
    expect(parseItems('not json')).toEqual([])
    expect(() => parseItems('[{"Key": "TEAM-1", "Summary": "Nothing works"}]')).toThrow('acli answered, but not with work items as the REST API has them: the list could not be read.')
  })

  it('reads a work item as an issue, by its key, with where it is on the site', () => {
    expect(toIssue(work)).toEqual({
      number: 123,
      key: 'TEAM-123',
      title: 'Nothing works',
      state: 'open',
      stateReason: null,
      author: 'Linus T',
      authorAvatarUrl: 'https://avatar/linus.png',
      url: `${SITE}/browse/TEAM-123`,
      createdAt: Date.parse('2026-11-01T09:00:00.000+0000'),
      updatedAt: Date.parse('2026-11-20T10:00:00.000+0000'),
      labels: ['bug', 'ui'],
      assignees: ['Ada Lovelace'],
    })
    const done = { ...work, fields: { ...work.fields, status: { name: 'Done', statusCategory: { key: 'done', name: 'Done' } }, assignee: null, labels: 'not a list' } }
    expect(toIssue(done)).toMatchObject({ state: 'closed', stateReason: 'completed', assignees: [], labels: [] })
    // Over by its name alone, where the category is not said.
    expect(toIssue({ ...work, fields: { ...work.fields, status: { name: 'Resolved' } } }).state).toBe('closed')
    expect(toIssue({ key: 'TEAM-5', fields: null })).toMatchObject({ number: 5, url: '', author: 'unknown' })
  })

  it('reads the comments of a work item, each as Atlassian Document Format or as text', () => {
    const page = `${SITE}/browse/TEAM-123`
    const listed = {
      comments: [
        { id: '100', body: { type: 'doc', content: [paragraph(said('Can you share the log?'))] }, author: linus, created: '2026-11-02T10:00:00.000+0000' },
        { id: 101, body: 'Plain text, as an older Jira keeps it', createdBy: { displayName: 'Ada Lovelace' }, created: '2026-11-03T10:00:00.000+0000' },
      ],
      total: 2,
    }
    expect(parseComments(JSON.stringify(listed), page)).toEqual([
      { author: 'Linus T', createdAt: Date.parse('2026-11-02T10:00:00.000+0000'), body: 'Can you share the log?', url: `${page}?focusedCommentId=100` },
      { author: 'Ada Lovelace', createdAt: Date.parse('2026-11-03T10:00:00.000+0000'), body: 'Plain text, as an older Jira keeps it', url: `${page}?focusedCommentId=101` },
    ])
    expect(parseComments(JSON.stringify(listed.comments), page)).toHaveLength(2)
    expect(parseComments('{"comments": "nope"}', page)).toEqual([])
    expect(parseComments('not json', page)).toEqual([])
    expect(toIssueDetails(work, listed, SITE)).toMatchObject({ body: 'It does not **work**', comments: listed.comments.map(() => expect.any(Object)), isAuthor: false, isAssignee: false })
    expect(toIssueDetails({ key: 'TEAM-5', fields: { summary: 'T', description: 'Plain' } }, null, SITE)).toMatchObject({ body: 'Plain', comments: [], url: `${SITE}/browse/TEAM-5` })
  })

  it('reads the key of what was made from the item itself, or from a key in what was written', () => {
    expect(createdKey('{"key":"TEAM-9","id":"1"}')).toBe('TEAM-9')
    expect(createdKey('[{"key":"X-1"}]')).toBe('X-1')
    expect(createdKey('Created team-9 at https://acme.atlassian.net/browse/team-9\n')).toBe('TEAM-9')
    expect(() => createdKey('Nothing recognizable')).toThrow('The work item was made, but its key could not be read from what acli wrote.')
  })

  it('names the site from a work item’s own address, and why the tool could not do as asked from its first lines', () => {
    expect(siteOf(work.self)).toBe(SITE)
    expect(siteOf('not an address')).toBe('')
    expect(siteOf(undefined)).toBe('')
    expect(failure('You are not logged in.\nRun: acli jira auth login\nThird line\nFourth line\n')).toBe('You are not logged in.\nRun: acli jira auth login\nThird line')
    expect(failure('')).toBe('acli failed.')
  })
})
