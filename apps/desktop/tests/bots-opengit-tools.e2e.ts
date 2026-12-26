import { promises as fs } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, configureAi, launchApp, releaseDataFolder, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined)
  }
  await cleanupFixtures()
})

const TOKEN = 'ghp_bots_opengit_e2e_token'

interface AiMessage {
  role: string
  text: string
}

interface AiRequestInfo {
  messages: AiMessage[]
  lastUser: string
  toolNames: string[]
}

type AiReply =
  | string
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
      .join('')
  }
  return ''
}

function sendSseReply(
  res: import('node:http').ServerResponse,
  model: string,
  reply: AiReply,
): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const send = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  if (typeof reply === 'string') {
    send({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })
    send({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
  } else {
    send({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: 0, id: reply.id, type: 'function', function: { name: reply.name, arguments: JSON.stringify(reply.args) } }],
          },
          finish_reason: null,
        },
      ],
    })
    send({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

async function startMultiTurnAi(handler: (req: AiRequestInfo) => AiReply | Promise<AiReply>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      void (async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          model?: string
          messages?: { role?: string; content?: unknown }[]
          tools?: { function?: { name?: string } }[]
        }
        const messages: AiMessage[] = (body.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractContentText(m.content),
        }))
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.text ?? ''
        const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? '').filter(Boolean)
        const reply = await handler({ messages, lastUser, toolNames })
        sendSseReply(res, body.model ?? 'stand-in', reply)
      })().catch((error: unknown) => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }))
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

interface FakeGitHubState {
  issues: Map<number, { number: number; title: string; body: string; state: string; labels: string[]; comments: { author: string; body: string }[] }>
  mergedPrs: { number: number; method: string }[]
  nextIssueNumber: number
  prState: 'OPEN' | 'MERGED'
}

async function startFakeGitHub(): Promise<{ url: string; state: FakeGitHubState; close: () => Promise<void> }> {
  const now = new Date().toISOString()
  const state: FakeGitHubState = {
    issues: new Map([
      [
        7,
        {
          number: 7,
          title: 'Broken login button',
          body: 'Clicking Sign In does nothing on Safari.',
          state: 'OPEN',
          labels: ['bug'],
          comments: [{ author: 'linus', body: 'Reproduced locally.' }],
        },
      ],
    ]),
    mergedPrs: [],
    nextIssueNumber: 8,
    prState: 'OPEN',
  }

  const issueGraphql = (number: number) => {
    const issue = state.issues.get(number)
    if (!issue) return null
    return {
      id: `I_kwDOissue${issue.number}`,
      number: issue.number,
      title: issue.title,
      state: issue.state,
      stateReason: null,
      author: { login: 'linus', avatarUrl: '' },
      url: `https://github.com/octocat/demo/issues/${issue.number}`,
      createdAt: now,
      updatedAt: now,
      labels: { nodes: issue.labels.map((name) => ({ name, color: 'd73a4a' })) },
      assignees: { nodes: [{ login: 'ada', avatarUrl: '' }] },
      body: issue.body,
      bodyHTML: `<p>${issue.body}</p>`,
      comments: {
        nodes: issue.comments.map((c, idx) => ({
          author: { login: c.author, avatarUrl: '' },
          createdAt: now,
          url: `https://github.com/octocat/demo/issues/${issue.number}#issuecomment-${idx + 1}`,
          body: c.body,
          bodyHTML: `<p>${c.body}</p>`,
        })),
      },
    }
  }

  const prGraphql = (number: number) => ({
    number,
    title: 'Fix login handler',
    state: state.prState,
    isDraft: false,
    author: { login: 'ada', avatarUrl: '' },
    headRefName: 'fix/login',
    headRefOid: '1'.repeat(40),
    headRepository: { name: 'demo' },
    headRepositoryOwner: { login: 'octocat' },
    isCrossRepository: false,
    baseRefName: 'main',
    reviewDecision: 'APPROVED',
    mergeable: 'MERGEABLE',
    additions: 12,
    deletions: 3,
    changedFiles: 1,
    createdAt: now,
    updatedAt: now,
    url: `https://github.com/octocat/demo/pull/${number}`,
    body: 'Fixes issue #7.',
    comments: { nodes: [] },
    reviews: { nodes: [] },
    reviewRequests: { nodes: [] },
    assignees: { nodes: [] },
    labels: { nodes: [{ name: 'bug' }] },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: '' }],
              },
            },
          },
        },
      ],
    },
  })

  const server: Server = createServer((req, res) => {
    void (async () => {
      const text = await readBody(req)
      const url = req.url ?? ''
      const method = req.method ?? 'GET'
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(value))
      }

      const auth = String(req.headers.authorization ?? '')
      if (auth !== `Bearer ${TOKEN}`) return json(401, { message: 'Bad credentials' })

      const parsed = text.startsWith('{') ? (JSON.parse(text) as { query?: string; variables?: Record<string, unknown> } & Record<string, unknown>) : {}

      if (url === '/user') return json(200, { login: 'ada' }, )
      if (url === '/graphql' && method === 'POST') {
        const query = parsed.query ?? ''
        const num = Number(parsed.variables?.number ?? 0)
        if (query.includes('pullRequest(number:')) {
          return json(200, {
            data: {
              repository: {
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: false,
                pullRequest: prGraphql(num),
              },
            },
          })
        }
        if (query.includes('deleteIssue(')) {
          const issueId = String(parsed.variables?.issueId ?? '')
          const match = /^I_kwDOissue(\d+)$/.exec(issueId)
          const targetNum = match ? Number(match[1]) : Number.NaN
          if (!Number.isInteger(targetNum) || !state.issues.has(targetNum)) {
            return json(200, { errors: [{ message: `Could not resolve to a node with the global id of '${issueId}'.` }] })
          }
          state.issues.delete(targetNum)
          return json(200, { data: { deleteIssue: { repository: { nameWithOwner: 'octocat/demo' } } } })
        }
        if (query.includes('issue(number:')) {
          return json(200, { data: { repository: { issue: issueGraphql(num) } } })
        }
        return json(200, { data: { repository: { issues: { nodes: [...state.issues.keys()].map((n) => issueGraphql(n)) } } } })
      }

      if (url === '/repos/octocat/demo/issues' && method === 'POST') {
        const num = state.nextIssueNumber++
        state.issues.set(num, {
          number: num,
          title: String(parsed.title ?? ''),
          body: String(parsed.body ?? ''),
          state: 'OPEN',
          labels: Array.isArray(parsed.labels) ? parsed.labels.map(String) : [],
          comments: [],
        })
        return json(201, { number: num })
      }

      const commentMatch = /^\/repos\/octocat\/demo\/issues\/(\d+)\/comments$/.exec(url)
      if (commentMatch && method === 'POST') {
        const issue = state.issues.get(Number(commentMatch[1]))
        if (!issue) return json(404, { message: 'Not found' })
        issue.comments.push({ author: 'ada', body: String(parsed.body ?? '') })
        return json(201, { id: issue.comments.length })
      }

      const patchIssueMatch = /^\/repos\/octocat\/demo\/issues\/(\d+)$/.exec(url)
      if (patchIssueMatch && method === 'PATCH') {
        const issue = state.issues.get(Number(patchIssueMatch[1]))
        if (!issue) return json(404, { message: 'Not found' })
        if (Array.isArray(parsed.labels)) issue.labels = parsed.labels.map(String)
        if (typeof parsed.state === 'string') issue.state = parsed.state.toUpperCase()
        return json(200, { number: issue.number })
      }

      const mergeMatch = /^\/repos\/octocat\/demo\/pulls\/(\d+)\/merge$/.exec(url)
      if (mergeMatch && method === 'PUT') {
        const num = Number(mergeMatch[1])
        const mergeMethod = String(parsed.merge_method ?? 'merge')
        state.mergedPrs.push({ number: num, method: mergeMethod })
        state.prState = 'MERGED'
        return json(200, { merged: true, sha: '9'.repeat(40) })
      }

      const parsedUrl = new URL(url, 'http://127.0.0.1')
      const workflowRuns = [
        {
          id: 9001,
          run_number: 48,
          run_attempt: 1,
          name: 'CI',
          display_title: 'Add alpha feature',
          status: 'completed',
          conclusion: 'failure',
          event: 'push',
          head_branch: 'feature/alpha',
          head_sha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
          actor: { login: 'ada', avatar_url: '' },
          run_started_at: '2026-12-26T10:00:00Z',
          created_at: '2026-12-26T09:59:55Z',
          updated_at: '2026-12-26T10:02:15Z',
          html_url: 'https://github.com/octocat/demo/actions/runs/9001',
        },
        {
          id: 9000,
          run_number: 47,
          run_attempt: 1,
          name: 'CI',
          display_title: 'Initial demo commit',
          status: 'completed',
          conclusion: 'success',
          event: 'push',
          head_branch: 'main',
          head_sha: '1111111222222233333334444444555555566666',
          actor: { login: 'linus', avatar_url: '' },
          run_started_at: '2026-12-26T09:00:00Z',
          created_at: '2026-12-26T08:59:55Z',
          updated_at: '2026-12-26T09:01:00Z',
          html_url: 'https://github.com/octocat/demo/actions/runs/9000',
        },
      ]

      if (parsedUrl.pathname === '/repos/octocat/demo/actions/runs' && method === 'GET') {
        const branchFilter = parsedUrl.searchParams.get('branch')
        const runs = branchFilter ? workflowRuns.filter((run) => run.head_branch === branchFilter) : workflowRuns
        return json(200, { workflow_runs: runs })
      }

      const runMatch = /^\/repos\/octocat\/demo\/actions\/runs\/(\d+)$/.exec(parsedUrl.pathname)
      if (runMatch && method === 'GET') {
        const run = workflowRuns.find((entry) => entry.id === Number(runMatch[1]))
        if (!run) return json(404, { message: 'Not found' })
        return json(200, run)
      }

      const jobsMatch = /^\/repos\/octocat\/demo\/actions\/runs\/(\d+)\/jobs$/.exec(parsedUrl.pathname)
      if (jobsMatch && method === 'GET') {
        if (Number(jobsMatch[1]) !== 9001) return json(200, { jobs: [] })
        return json(200, {
          jobs: [
            {
              id: 501,
              name: 'unit-tests',
              status: 'completed',
              conclusion: 'failure',
              started_at: '2026-12-26T10:00:05Z',
              completed_at: '2026-12-26T10:02:10Z',
              runner_name: 'ubuntu-latest-4',
              html_url: 'https://github.com/octocat/demo/actions/runs/9001/job/501',
              steps: [
                {
                  name: 'Checkout',
                  number: 1,
                  status: 'completed',
                  conclusion: 'success',
                  started_at: '2026-12-26T10:00:05Z',
                  completed_at: '2026-12-26T10:00:12Z',
                },
                {
                  name: 'Run vitest',
                  number: 2,
                  status: 'completed',
                  conclusion: 'failure',
                  started_at: '2026-12-26T10:00:12Z',
                  completed_at: '2026-12-26T10:02:10Z',
                },
              ],
            },
          ],
        })
      }

      return json(404, { message: `Unhandled fake GitHub route: ${method} ${url}` })
    })().catch((error: unknown) => {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: error instanceof Error ? error.message : String(error) }))
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

async function createBot(page: LaunchedApp['page'], name: string, profile: string): Promise<void> {
  await page.getByTestId('toolbar-bots').click()
  await page.getByTestId('bots-pane').waitFor()
  await page.getByTestId('bots-new').click()
  const dialog = page.getByRole('dialog', { name: 'New bot' })
  await dialog.waitFor()
  await dialog.getByLabel('Name').fill(name)
  await dialog.getByLabel('Profile').fill(profile)
  await dialog.getByRole('button', { name: 'Create bot' }).click()
  await page.getByTestId('bot-chat-title').getByText(name).waitFor()
}

describe('Bots OpenGit read and action tools E2E', () => {
  test('read tools return real repository, git, and fake GitHub issue data without prompting', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# opengit bot demo\n')
      f.commit('Initial demo commit', '2026-11-01T10:00:00Z')
      f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
      f.git(['checkout', '-q', '-b', 'feature/alpha'])
      await f.write('alpha.txt', 'alpha value\n')
      f.commit('Add alpha feature', '2026-11-02T10:00:00Z')
      f.git(['tag', '-a', 'v0.1.0', '-m', 'Alpha release'])
      f.git(['checkout', '-q', 'main'])
      await f.write('dirty.md', 'pending edits\n')
    })
    const fakeGh = await startFakeGitHub()
    cleanups.push(() => fakeGh.close())

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-read-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const toolOutputs: Record<string, string> = {}
    let step = 0
    let seq = 0
    const queue: { name: string; args: Record<string, unknown> }[] = [
      { name: 'list_repositories', args: {} },
      { name: 'git_status', args: { repoPath: fixture.dir } },
      { name: 'git_list_branches', args: { repoPath: fixture.dir } },
      { name: 'git_list_tags', args: { repoPath: fixture.dir } },
      { name: 'git_search_history', args: { repoPath: fixture.dir, rev: 'feature/alpha', query: 'alpha' } },
      { name: 'git_show_commit', args: { repoPath: fixture.dir, rev: 'feature/alpha' } },
      { name: 'view_issue', args: { repoPath: fixture.dir, issue: 7 } },
      { name: 'list_workflow_runs', args: { repoPath: fixture.dir, branch: 'feature/alpha' } },
      { name: 'view_workflow_run', args: { repoPath: fixture.dir, runId: 9001 } },
    ]
    let lastCalled = ''

    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool' && lastCalled) {
        toolOutputs[lastCalled] = last.text
      }
      if (step < queue.length) {
        const next = queue[step++]!
        lastCalled = next.name
        return { type: 'tool_call', id: `read-${++seq}`, name: next.name, args: next.args }
      }
      return 'All read inspections completed.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({
      openPath: fixture.dir,
      userDataDir,
      env: { OPENGIT_GITHUB_API_URL: fakeGh.url },
    })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.evaluate(
      async ({ token }) => {
        const res = await window.opengit.invoke('github.signInWithToken', [{ host: 'github.com', token }])
        if (!res.ok) throw new Error(res.error.message)
      },
      { token: TOKEN },
    )
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    await createBot(page, 'Inspector Bot', 'Inspect repositories and issues.')
    await page.getByTestId('bot-input').fill('Inspect the repo and issue #7')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'All read inspections completed.' }).waitFor()

    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    expect(toolOutputs.list_repositories).toContain(fixture.dir)
    expect(toolOutputs.git_status).toContain('dirty.md')
    expect(toolOutputs.git_list_branches).toContain('feature/alpha')
    expect(toolOutputs.git_list_tags).toContain('v0.1.0')
    expect(toolOutputs.git_search_history).toContain('Add alpha feature')
    expect(toolOutputs.git_show_commit).toContain('+alpha value')
    expect(toolOutputs.view_issue).toContain('Broken login button')
    expect(toolOutputs.view_issue).toContain('Reproduced locally.')
    expect(toolOutputs.list_workflow_runs).toContain('CI #48')
    expect(toolOutputs.list_workflow_runs).toContain('id: 9001')
    expect(toolOutputs.list_workflow_runs).toContain('feature/alpha')
    expect(toolOutputs.list_workflow_runs).not.toContain('id: 9000')
    expect(toolOutputs.view_workflow_run).toContain('unit-tests')
    expect(toolOutputs.view_workflow_run).toContain('ubuntu-latest-4')
    expect(toolOutputs.view_workflow_run).toContain('Run vitest')
    expect(toolOutputs.view_workflow_run).toContain('completed (failure)')

    // Tool-call chips are hidden by default until revealed, and then visibly attribute each call to the bot.
    expect(await page.getByTestId('bot-tool').count()).toBe(0)
    await page.getByTestId('bot-toggle-traces').click()
    const actors = await page.getByTestId('bot-tool-actor').allInnerTexts()
    expect(actors.length).toBe(queue.length)
    expect(actors.every((text) => text === 'Inspector Bot')).toBe(true)
  })

  test('runs opengit-action tools without approval prompts in full access mode (including across restart) and records scope:bot activity', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# actions demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    })
    const fakeGh = await startFakeGitHub()
    cleanups.push(() => fakeGh.close())

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-actions-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let callSeq = 0
    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        if (last.text.includes('did not allow')) return `DENIED:${req.lastUser}`
        return `OK:${req.lastUser}:${last.text.replace(/\s+/g, ' ').slice(0, 80)}`
      }
      if (req.lastUser.startsWith('COMMENT:')) {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'comment_on_issue',
          args: { repoPath: fixture.dir, issue: 7, body: req.lastUser.slice('COMMENT:'.length) },
        }
      }
      if (req.lastUser.startsWith('LABEL:')) {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'label_issue',
          args: { repoPath: fixture.dir, issue: 7, add: [req.lastUser.slice('LABEL:'.length)] },
        }
      }
      if (req.lastUser.startsWith('CREATE:')) {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'create_issue',
          args: { repoPath: fixture.dir, title: req.lastUser.slice('CREATE:'.length), body: 'Opened by bot.' },
        }
      }
      if (req.lastUser.startsWith('DELETE:')) {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'delete_issue',
          args: { repoPath: fixture.dir, issue: Number(req.lastUser.slice('DELETE:'.length)) },
        }
      }
      if (req.lastUser === 'MERGE_PR') {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'merge_pull_request',
          args: { repoPath: fixture.dir, number: 12, method: 'squash' },
        }
      }
      if (req.lastUser === 'OPEN_README') {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'open_file_in_editor',
          args: { repoPath: fixture.dir, filePath: 'README.md' },
        }
      }
      return 'Done.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({
      openPath: fixture.dir,
      userDataDir,
      env: { OPENGIT_GITHUB_API_URL: fakeGh.url },
    })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.evaluate(
      async ({ token }) => {
        const res = await window.opengit.invoke('github.signInWithToken', [{ host: 'github.com', token }])
        if (!res.ok) throw new Error(res.error.message)
      },
      { token: TOKEN },
    )
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    await createBot(page, 'Release Bot', 'Help manage issues and PRs.')

    // 1. comment_on_issue executes directly without approval prompt.
    await page.getByTestId('bot-input').fill('COMMENT:posted-without-prompt')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'OK:COMMENT:posted-without-prompt' }).waitFor()
    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.issues.get(7)!.comments.some((c) => c.body === 'posted-without-prompt')).toBe(true)

    // 2. label_issue executes directly without prompting.
    await page.getByTestId('bot-input').fill('LABEL:triaged')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'OK:LABEL:triaged' }).waitFor()
    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.issues.get(7)!.labels).toContain('triaged')

    await page.getByTestId('bot-input').fill('LABEL:priority')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'OK:LABEL:priority' }).waitFor()
    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.issues.get(7)!.labels).toContain('priority')

    // 3. Create issue, delete issue, merge PR, and open file in editor (all unprompted).
    await page.getByTestId('bot-input').fill('CREATE:Bot follow-up')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'OK:CREATE:Bot follow-up' }).waitFor()
    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.issues.get(8)?.title).toBe('Bot follow-up')

    await page.getByTestId('bot-input').fill('DELETE:8')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Deleted github issue #8: Bot follow-up' }).waitFor()
    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.issues.has(8)).toBe(false)

    await page.getByTestId('bot-input').fill('MERGE_PR')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'OK:MERGE_PR' }).waitFor()
    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.mergedPrs).toEqual([{ number: 12, method: 'squash' }])

    await page.getByTestId('bot-input').fill('OPEN_README')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'OK:OPEN_README' }).waitFor()
    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    const openedPaths = await fs.readFile(path.join(userDataDir, 'opened-paths.txt'), 'utf8')
    expect(openedPaths).toContain(path.join(await fs.realpath(fixture.dir), 'README.md'))

    // 4. Activity log -> Bots shows all executed actions with bot attribution.
    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()
    await page.getByRole('radio', { name: 'Bots', exact: true }).click()
    await expect.poll(() => page.getByTestId('activity-entry').count()).toBeGreaterThanOrEqual(6)
    const activityText = (await page.getByTestId('activity-entry').allInnerTexts()).join('\n')
    expect(activityText).toContain('Bot (Release Bot): Comment on issue')
    expect(activityText).toContain('Bot (Release Bot): Label issue')
    expect(activityText).toContain('Bot (Release Bot): Create issue')
    expect(activityText).toContain('Bot (Release Bot): Delete issue')
    expect(activityText).toContain('Bot (Release Bot): Merge pull request')
    expect(activityText).toContain('Bot (Release Bot): Open file in editor')

    // 5. Restart Electron -> opengit-action tools continue to run without prompting.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    app = await launchApp({
      openPath: fixture.dir,
      userDataDir,
      env: { OPENGIT_GITHUB_API_URL: fakeGh.url },
    })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bot-row').filter({ hasText: 'Release Bot' }).click()
    await page.getByTestId('bot-chat-title').getByText('Release Bot').waitFor()

    await page.getByTestId('bot-input').fill('LABEL:after-restart')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'OK:LABEL:after-restart' }).waitFor()
    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.issues.get(7)!.labels).toContain('after-restart')
  })

  test('bot commits carry the active profile git identity', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# identity demo\n')
      f.commit('Seed commit', '2026-11-01T10:00:00Z')
      await f.write('bot-note.txt', 'hello from bot\n')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-identity-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    await fs.writeFile(
      path.join(userDataDir, 'profiles.json'),
      JSON.stringify(
        [
          {
            id: 'default',
            name: 'Work Profile',
            authorName: 'Profile Bot Author',
            email: 'profile-bot-author@example.com',
            syncGitconfig: false,
          },
        ],
        null,
        2,
      ),
      'utf8',
    )

    let stageDone = false
    let commitDone = false
    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (req.lastUser.includes('Stage and commit bot-note.txt')) {
        if (!stageDone) {
          stageDone = true
          return { type: 'tool_call', id: 'git-stage-1', name: 'git_stage', args: { repoPath: fixture.dir, paths: ['bot-note.txt'] } }
        }
        if (!commitDone && last?.role === 'tool') {
          commitDone = true
          return { type: 'tool_call', id: 'git-commit-1', name: 'git_commit', args: { repoPath: fixture.dir, message: 'Add bot note' } }
        }
        return `Commit completed: ${last?.text ?? ''}`
      }
      return 'Ready.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    await createBot(page, 'Commit Bot', 'Stage and commit changes when approved.')
    await page.getByTestId('bot-input').fill('Stage and commit bot-note.txt')
    await page.getByTestId('bot-input').press('Enter')

    // git_stage and git_commit run without approval prompts in full access mode.
    const reply = page.getByTestId('bot-message-assistant').filter({ hasText: 'Commit completed:' })
    await reply.waitFor()
    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    const replyText = await reply.innerText()
    expect(replyText).toContain('Profile Bot Author')
    expect(replyText).toContain('profile-bot-author@example.com')

    const headIdentity = fixture.git(['log', '-1', '--format=%an|%ae|%cn|%ce|%s']).trim()
    expect(headIdentity).toBe('Profile Bot Author|profile-bot-author@example.com|Profile Bot Author|profile-bot-author@example.com|Add bot note')
  })
})
