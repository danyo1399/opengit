import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { adfToMarkdown, textToAdf } from '../src/shared/adf'
import {
  OWN_OPEN_WORK_ITEMS,
  commentCreateArgs,
  commentListArgs,
  createArgs,
  deleteArgs,
  editArgs,
  normalizeJiraBaseUrl,
  numberOf,
  searchArgs,
  viewArgs,
  workItemQuery,
} from '../src/shared/jira'
import type { JiraAccountStore, StoredJiraAccount } from '../src/main/jiraAccounts'
import { createJiraApi, createdKey, failure, isWorkItemIdOrKey, isWorkItemKey, parseComments, parseItems, siteOf, toIssue, toIssueDetails } from '../src/main/jira'
import type { JiraAccount } from '../src/shared/types'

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
    expect(isWorkItemIdOrKey('TEAM-123')).toBe(true)
    expect(isWorkItemIdOrKey('10042')).toBe(true)
    expect(isWorkItemIdOrKey('0')).toBe(false)
    expect(deleteArgs('TEAM-123')).toEqual(['jira', 'workitem', 'delete', '--key', 'TEAM-123', '--yes'])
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

  it('names the site from a work item’s own address, preserving context paths, and why the tool could not do as asked from its first lines', () => {
    expect(siteOf(work.self)).toBe(SITE)
    expect(siteOf('https://company.com/jira/rest/api/2/issue/1001')).toBe('https://company.com/jira')
    expect(siteOf('not an address')).toBe('')
    expect(siteOf(undefined)).toBe('')
    expect(failure('You are not logged in.\nRun: acli jira auth login\nThird line\nFourth line\n')).toBe('You are not logged in.\nRun: acli jira auth login\nThird line')
    expect(failure('')).toBe('acli failed.')
  })

  it('uses fallbackSite and extracts comment counts when present', () => {
    const serverItem = {
      key: 'PROJ-42',
      fields: {
        summary: 'With comments',
        status: { name: 'Open' },
        comment: { total: 3 },
      },
    }
    expect(toIssue(serverItem, 'https://company.com/jira')).toMatchObject({
      key: 'PROJ-42',
      url: 'https://company.com/jira/browse/PROJ-42',
      commentCount: 3,
    })
  })

  it('matches author and assignee and includes transitions in toIssueDetails when options are given', () => {
    const detailed = {
      ...work,
      fields: {
        ...work.fields,
        creator: { accountId: 'acc-1', displayName: 'Linus T' },
        assignee: { accountId: 'acc-2', displayName: 'Ada Lovelace' },
      },
    }
    expect(toIssueDetails(detailed, null, SITE, { accountId: 'acc-2', displayName: 'Ada Lovelace', states: ['Done', 'Review'] })).toMatchObject({
      isAuthor: false,
      isAssignee: true,
      states: ['Done', 'Review'],
    })
    expect(toIssueDetails(detailed, null, SITE, { accountId: 'acc-1', displayName: 'Linus T' })).toMatchObject({
      isAuthor: true,
      isAssignee: false,
    })
  })
})

describe('normalizeJiraBaseUrl', () => {
  it('normalizes schemes, trailing slashes, API paths, and preserves context paths', () => {
    expect(normalizeJiraBaseUrl('acme.atlassian.net')).toBe('https://acme.atlassian.net')
    expect(normalizeJiraBaseUrl('https://acme.atlassian.net/')).toBe('https://acme.atlassian.net')
    expect(normalizeJiraBaseUrl('https://company.com/jira/')).toBe('https://company.com/jira')
    expect(normalizeJiraBaseUrl('https://company.com/jira/rest/api/2/myself')).toBe('https://company.com/jira')
    expect(normalizeJiraBaseUrl('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080')
  })

  it('rejects empty URLs, unsupported schemes, and embedded credentials', () => {
    expect(() => normalizeJiraBaseUrl('')).toThrow()
    expect(() => normalizeJiraBaseUrl('ftp://acme.atlassian.net')).toThrow()
    expect(() => normalizeJiraBaseUrl('https://user:pass@acme.atlassian.net')).toThrow()
  })
})

describe('textToAdf', () => {
  it('converts plain text paragraphs and line breaks into ADF and round-trips through adfToMarkdown', () => {
    expect(textToAdf('')).toEqual({ type: 'doc', version: 1, content: [] })
    expect(textToAdf('   \n  ')).toEqual({ type: 'doc', version: 1, content: [] })
    const single = textToAdf('Hello Jira')
    expect(single).toEqual({
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello Jira' }] }],
    })
    const multi = textToAdf('Line one\r\nLine two\n\nSecond paragraph')
    expect(multi).toEqual({
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Line one' }, { type: 'hardBreak' }, { type: 'text', text: 'Line two' }],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Second paragraph' }],
        },
      ],
    })
    expect(adfToMarkdown(multi)).toBe('Line one\nLine two\n\nSecond paragraph')
  })
})

describe('Jira REST client via PAT / API token', () => {
  const closers: (() => Promise<void>)[] = []
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()))
  })

  const bodyOf = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks).toString('utf8')
  }

  const startServer = async (
    handler: (req: { method: string; url: string; auth: string; body: unknown }, res: { json: (status: number, data: unknown) => void }) => void,
  ): Promise<string> => {
    const server: Server = createServer((req, res) => {
      void bodyOf(req).then((raw) => {
        const parsed = raw.trim() ? JSON.parse(raw) : null
        handler(
          { method: req.method ?? 'GET', url: req.url ?? '', auth: String(req.headers.authorization ?? ''), body: parsed },
          {
            json: (status, data) => {
              res.writeHead(status, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify(data))
            },
          },
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    )
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  const memoryStore = (): JiraAccountStore => {
    let current: StoredJiraAccount | null = null
    return {
      async get() {
        return current
      },
      async save(account) {
        current = { ...account, encrypted: true }
        return current
      },
      async remove() {
        current = null
      },
    }
  }

  it('supports Jira Cloud v3 with Basic auth (email + API token) and ADF payloads', async () => {
    const requests: { method: string; url: string; auth: string; body: unknown }[] = []
    const comments = [{ id: '1', author: { displayName: 'Linus T' }, body: textToAdf('Initial note'), created: '2026-11-02T10:00:00.000+0000' }]
    let statusName = 'In Progress'
    let created = false

    const baseUrl = await startServer((req, res) => {
      requests.push(req)
      const expectedAuth = `Basic ${Buffer.from('ada@acme.com:cloud-api-token').toString('base64')}`
      if (req.auth !== expectedAuth) return res.json(401, { errorMessages: ['Unauthorized'] })
      if (req.url === '/rest/api/3/myself') {
        return res.json(200, { accountId: 'acc-ada', displayName: 'Ada Lovelace', emailAddress: 'ada@acme.com' })
      }
      if (req.url === '/rest/api/3/search/jql' && req.method === 'POST') {
        return res.json(200, {
          issues: [
            {
              key: 'TEAM-7',
              self: `${baseUrl}/rest/api/3/issue/1007`,
              fields: {
                summary: 'Cloud issue',
                status: { name: statusName, statusCategory: { key: 'indeterminate' } },
                creator: { accountId: 'acc-ada', displayName: 'Ada Lovelace' },
                assignee: { accountId: 'acc-ada', displayName: 'Ada Lovelace' },
                labels: ['cloud'],
                comment: { total: comments.length },
              },
            },
          ],
        })
      }
      if (req.url === '/rest/api/3/issue/TEAM-7' && req.method === 'GET') {
        return res.json(200, {
          key: 'TEAM-7',
          self: `${baseUrl}/rest/api/3/issue/1007`,
          fields: {
            summary: 'Cloud issue',
            status: { name: statusName, statusCategory: { key: statusName === 'Done' ? 'done' : 'indeterminate' } },
            creator: { accountId: 'acc-ada', displayName: 'Ada Lovelace' },
            assignee: { accountId: 'acc-ada', displayName: 'Ada Lovelace' },
            description: textToAdf('Cloud description'),
          },
        })
      }
      if (req.url === '/rest/api/3/issue/TEAM-7' && req.method === 'PUT') {
        return res.json(204, {})
      }
      if (req.url === '/rest/api/3/user/assignable/search?issueKey=TEAM-7&maxResults=50' && req.method === 'GET') {
        return res.json(200, [
          { accountId: 'acc-ada', displayName: 'Ada Lovelace', emailAddress: 'ada@acme.com', avatarUrls: { '48x48': 'https://avatars/ada' } },
          { accountId: 'acc-linus', displayName: 'Linus T' },
        ])
      }
      if (req.url === '/rest/api/3/label?maxResults=100' && req.method === 'GET') {
        return res.json(200, { values: ['backend', 'frontend'] })
      }
      if (req.url === '/rest/api/3/issue/TEAM-7/comment?maxResults=200' && req.method === 'GET') {
        return res.json(200, { comments })
      }
      if (req.url === '/rest/api/3/issue/TEAM-7/comment' && req.method === 'POST') {
        const body = (req.body as { body: unknown }).body
        comments.push({ id: '2', author: { displayName: 'Ada Lovelace' }, body: body as Record<string, unknown>, created: '2026-11-03T10:00:00.000+0000' })
        return res.json(201, { id: '2' })
      }
      if (req.url === '/rest/api/3/issue/TEAM-7/transitions' && req.method === 'GET') {
        return res.json(200, {
          transitions: [
            { id: '11', name: 'In Progress', to: { name: 'In Progress' } },
            { id: '21', name: 'Done', to: { name: 'Done' } },
          ],
        })
      }
      if (req.url === '/rest/api/3/issue/TEAM-7/transitions' && req.method === 'POST') {
        if ((req.body as { transition: { id: string } }).transition.id === '21') statusName = 'Done'
        return res.json(204, {})
      }
      if (req.url === '/rest/api/3/issue' && req.method === 'POST') {
        created = true
        return res.json(201, { key: 'TEAM-9' })
      }
      if (req.url === '/rest/api/3/issue/TEAM-9' && req.method === 'GET') {
        return res.json(200, {
          key: 'TEAM-9',
          self: `${baseUrl}/rest/api/3/issue/1009`,
          fields: { summary: 'Created via REST', status: { name: 'To Do' }, description: textToAdf('Hello') },
        })
      }
      if (req.url.startsWith('/rest/api/3/issue/TEAM-9/')) {
        return req.url.includes('comment') ? res.json(200, { comments: [] }) : res.json(200, { transitions: [] })
      }
      return res.json(404, { errorMessages: ['Not found'] })
    })

    const events: (JiraAccount | null)[] = []
    const api = createJiraApi({ accounts: memoryStore(), onAccountChanged: (acc) => events.push(acc) })

    const account = await api.signInWithToken({ baseUrl, email: 'ada@acme.com', token: 'cloud-api-token' })
    expect(account).toEqual({
      baseUrl,
      displayName: 'Ada Lovelace',
      email: 'ada@acme.com',
      authType: 'basic',
      apiVersion: 3,
      encrypted: true,
    })
    expect('token' in account).toBe(false)
    expect(await api.connection()).toEqual({ ready: true, reason: '', site: baseUrl, displayName: 'Ada Lovelace' })

    const listed = await api.listWorkItems('assignee = currentUser()')
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ key: 'TEAM-7', title: 'Cloud issue', commentCount: 1 })
    const searchReq = requests.find((r) => r.url === '/rest/api/3/search/jql')
    expect((searchReq?.body as { fields: string[] }).fields).toContain('summary')

    const viewed = await api.viewWorkItem('TEAM-7')
    expect(viewed).toMatchObject({ isAuthor: true, isAssignee: true, body: 'Cloud description', statusName: 'In Progress', states: ['Done'] })

    const editOpts = await api.workItemEditOptions('TEAM-7')
    expect(editOpts).toEqual({
      labels: [{ name: 'backend' }, { name: 'frontend' }],
      assignees: [
        { id: 'acc-ada', label: 'Ada Lovelace', secondary: 'ada@acme.com', avatarUrl: 'https://avatars/ada' },
        { id: 'acc-linus', label: 'Linus T' },
      ],
      singleAssignee: true,
      allowCustomLabels: true,
      allowCustomAssignees: false,
    })

    await api.updateWorkItem('TEAM-7', { title: 'Updated cloud issue', body: 'Updated body', labels: ['backend'], assignees: ['acc-linus'] })
    const putReq = requests.find((r) => r.url === '/rest/api/3/issue/TEAM-7' && r.method === 'PUT')
    expect(putReq?.body).toEqual({
      fields: {
        summary: 'Updated cloud issue',
        description: textToAdf('Updated body'),
        labels: ['backend'],
        assignee: { accountId: 'acc-linus' },
      },
    })

    const commented = await api.commentOnWorkItem('TEAM-7', 'Adding ADF note')
    expect(commented.comments).toHaveLength(2)
    const commentPost = requests.find((r) => r.url === '/rest/api/3/issue/TEAM-7/comment' && r.method === 'POST')
    expect((commentPost?.body as { body: { type: string } }).body.type).toBe('doc')

    const moved = await api.transitionWorkItem('TEAM-7', 'Done')
    expect(moved.state).toBe('closed')

    const made = await api.createWorkItem({ project: 'TEAM', type: 'Task', title: 'Created via REST', body: 'Hello' })
    expect(created).toBe(true)
    expect(made.key).toBe('TEAM-9')
    const createPost = requests.find((r) => r.url === '/rest/api/3/issue' && r.method === 'POST')
    expect((createPost?.body as { fields: { description: { type: string } } }).fields.description.type).toBe('doc')
    expect(events).toHaveLength(1)
  })

  it('supports Jira Data Center / Server v2 with Bearer PAT, plain text bodies, 401 refusal handling, and signOut', async () => {
    const requests: { method: string; url: string; auth: string; body: unknown }[] = []
    let revoked = false

    const rootUrl = await startServer((req, res) => {
      requests.push(req)
      if (req.auth !== 'Bearer pat-secret' || revoked) return res.json(401, { message: 'Invalid PAT' })
      // Data Center / Server does not have /rest/api/3
      if (req.url.startsWith('/jira/rest/api/3/')) return res.json(404, { message: 'Not found' })
      if (req.url === '/jira/rest/api/2/myself') {
        return res.json(200, { name: 'ada', key: 'ada', displayName: 'Ada Server' })
      }
      if (req.url === '/jira/rest/api/2/search' && req.method === 'POST') {
        return res.json(200, {
          issues: [
            {
              key: 'OPS-5',
              self: `${rootUrl}/jira/rest/api/2/issue/500`,
              fields: { summary: 'Server task', status: { name: 'Open' } },
            },
          ],
        })
      }
      if (req.url === '/jira/rest/api/2/issue/OPS-5' && req.method === 'GET') {
        return res.json(200, {
          key: 'OPS-5',
          self: `${rootUrl}/jira/rest/api/2/issue/500`,
          fields: { summary: 'Server task', status: { name: 'Open' }, description: 'Plain text description' },
        })
      }
      if (req.url === '/jira/rest/api/2/issue/OPS-5' && req.method === 'PUT') {
        return res.json(204, {})
      }
      if (req.url === '/jira/rest/api/2/user/assignable/search?issueKey=OPS-5&maxResults=50' && req.method === 'GET') {
        return res.json(200, [{ name: 'ada', displayName: 'Ada Server' }])
      }
      if (req.url === '/jira/rest/api/2/issue/OPS-5/comment?maxResults=200') return res.json(200, { comments: [] })
      if (req.url === '/jira/rest/api/2/issue/OPS-5/transitions') return res.json(200, { transitions: [] })
      if (req.url === '/jira/rest/api/2/issue/OPS-5/comment' && req.method === 'POST') return res.json(201, { id: '10' })
      if (req.url === '/jira/rest/api/2/issue' && req.method === 'POST') return res.json(201, { key: 'OPS-6' })
      if (req.url.startsWith('/jira/rest/api/2/issue/OPS-6')) {
        return req.url.includes('comment')
          ? res.json(200, { comments: [] })
          : req.url.includes('transitions')
            ? res.json(200, { transitions: [] })
            : res.json(200, { key: 'OPS-6', fields: { summary: 'New', status: { name: 'Open' } } })
      }
      return res.json(404, {})
    })

    const baseUrl = `${rootUrl}/jira`
    const events: (JiraAccount | null)[] = []
    const api = createJiraApi({ accounts: memoryStore(), onAccountChanged: (acc) => events.push(acc) })

    const account = await api.signInWithToken({ baseUrl, token: 'pat-secret' })
    expect(account).toMatchObject({
      baseUrl,
      displayName: 'Ada Server',
      email: '',
      authType: 'bearer',
      apiVersion: 2,
    })

    const listed = await api.listWorkItems('project = OPS')
    expect(listed[0]).toMatchObject({ key: 'OPS-5', url: `${baseUrl}/browse/OPS-5` })

    await api.commentOnWorkItem('OPS-5', 'Plain comment')
    const commentPost = requests.find((r) => r.url === '/jira/rest/api/2/issue/OPS-5/comment' && r.method === 'POST')
    expect((commentPost?.body as { body: unknown }).body).toBe('Plain comment')

    await api.createWorkItem({ project: 'OPS', type: 'Task', title: 'New', body: 'Plain desc' })
    const createPost = requests.find((r) => r.url === '/jira/rest/api/2/issue' && r.method === 'POST')
    expect((createPost?.body as { fields: { description: unknown } }).fields.description).toBe('Plain desc')

    await api.updateWorkItem('OPS-5', { title: 'Updated server task', body: 'Plain updated', assignees: [] })
    const v2Put = requests.find((r) => r.url === '/jira/rest/api/2/issue/OPS-5' && r.method === 'PUT')
    expect(v2Put?.body).toEqual({
      fields: {
        summary: 'Updated server task',
        description: 'Plain updated',
        assignee: null,
      },
    })
    expect(editArgs('TEAM-7', { title: 'New summary', body: 'Desc', labels: ['bug'], assignees: ['ada'] })).toEqual([
      'jira',
      'workitem',
      'edit',
      '--key',
      'TEAM-7',
      '--yes',
      '--summary',
      'New summary',
      '--description',
      'Desc',
      '--labels',
      'bug',
      '--assignee',
      'ada',
    ])
    expect(editArgs('TEAM-7', { assignees: [] })).toEqual(['jira', 'workitem', 'edit', '--key', 'TEAM-7', '--yes', '--remove-assignee'])

    // Token revoked -> 401 marks account refused and emits change event
    revoked = true
    await expect(api.listWorkItems('project = OPS')).rejects.toThrow('Jira refused your token.')
    expect(events.at(-1)).toMatchObject({ refused: true, baseUrl })
    expect(await api.account()).toMatchObject({ refused: true })

    await api.signOut()
    expect(await api.account()).toBeNull()
    expect(events.at(-1)).toBeNull()
  })

  it('deletes Jira work items via REST with deleteSubtasks default false, opt-in true, subtask error, and numeric ID support', async () => {
    const deletedKeys = new Set<string>()
    let hasSubtasks = true
    const requests: { method: string; url: string }[] = []
    const rootUrl = await startServer((req, res) => {
      requests.push({ method: req.method, url: req.url })
      if (req.url === '/rest/api/3/myself') {
        return res.json(200, { accountId: 'acc-1', displayName: 'Ada Cloud', emailAddress: 'ada@acme.com' })
      }
      if ((req.url === '/rest/api/3/issue/TEAM-7' || req.url === '/rest/api/3/issue/10042') && req.method === 'GET') {
        if (deletedKeys.has('TEAM-7')) {
          return res.json(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] })
        }
        return res.json(200, {
          key: 'TEAM-7',
          id: '10042',
          self: `${rootUrl}/rest/api/3/issue/10042`,
          fields: {
            summary: 'Fix auth redirect',
            status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
            description: textToAdf('Redirect fails.'),
          },
        })
      }
      if (req.url === '/rest/api/3/issue/TEAM-7/comment?maxResults=200') return res.json(200, { comments: [] })
      if (req.url === '/rest/api/3/issue/TEAM-7/transitions') return res.json(200, { transitions: [] })
      if (req.url.startsWith('/rest/api/3/issue/TEAM-7?deleteSubtasks=') && req.method === 'DELETE') {
        const allowSubtasks = req.url.endsWith('deleteSubtasks=true')
        if (hasSubtasks && !allowSubtasks) {
          return res.json(400, {
            errorMessages: ['The issue TEAM-7 has subtasks. You must specify the deleteSubtasks parameter to delete this issue.'],
          })
        }
        deletedKeys.add('TEAM-7')
        return res.json(204, {})
      }
      return res.json(404, { errorMessages: ['Issue does not exist.'] })
    })

    const api = createJiraApi({ accounts: memoryStore() })
    await api.signInWithToken({ baseUrl: rootUrl, email: 'ada@acme.com', token: 'api-token' })

    // Invalid key fails before hitting Jira.
    await expect(api.deleteIssue('not a key')).rejects.toThrow(/not the key of a work item/i)

    // Default deleteSubtasks=false fails cleanly with actionable guidance when subtasks exist.
    await expect(api.deleteIssue('TEAM-7')).rejects.toThrow(/deleteSubtasks: true|delete the subtasks first/i)
    expect(requests.some((r) => r.method === 'DELETE' && r.url === '/rest/api/3/issue/TEAM-7?deleteSubtasks=false')).toBe(true)

    // Opt-in deleteSubtasks=true deletes and returns pre-delete snapshot (also works via numeric Jira ID).
    const snapshot = await api.deleteIssue('10042', { deleteSubtasks: true })
    expect(snapshot).toMatchObject({ key: 'TEAM-7', number: 7, title: 'Fix auth redirect', body: 'Redirect fails.' })
    expect(requests.some((r) => r.method === 'DELETE' && r.url === '/rest/api/3/issue/TEAM-7?deleteSubtasks=true')).toBe(true)

    // Subsequent delete/view on already-deleted item surfaces 404 clearly.
    hasSubtasks = false
    await expect(api.deleteIssue('TEAM-7')).rejects.toThrow(/404|does not exist/i)
  })
})
