import { promises as fs } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, configureAi, launchApp, openBotsWindow, releaseDataFolder, type LaunchedApp } from './harness'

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

interface FakePullRequest {
  number: number
  title: string
  body: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  isDraft: boolean
  headRefName: string
  baseRefName: string
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | ''
  labels: string[]
  assignees: string[]
  requestedReviewers: string[]
  comments: { author: string; body: string }[]
  reviews: { author: string; state: string; body: string }[]
}

interface FakeGitHubState {
  issues: Map<number, { number: number; title: string; body: string; state: string; labels: string[]; comments: { author: string; body: string }[] }>
  prs: Map<number, FakePullRequest>
  mergedPrs: { number: number; method: string }[]
  nextIssueNumber: number
  nextPrNumber: number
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
    prs: new Map([
      [
        12,
        {
          number: 12,
          title: 'Fix login handler',
          body: 'Fixes issue #7.',
          state: 'OPEN',
          isDraft: false,
          headRefName: 'fix/login',
          baseRefName: 'main',
          reviewDecision: 'APPROVED',
          labels: ['bug'],
          assignees: [],
          requestedReviewers: [],
          comments: [],
          reviews: [],
        },
      ],
    ]),
    mergedPrs: [],
    nextIssueNumber: 8,
    nextPrNumber: 13,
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

  const prGraphql = (number: number) => {
    const pr = state.prs.get(number)
    if (!pr) return null
    return {
      id: `PR_kwDOpr${pr.number}`,
      number: pr.number,
      title: pr.title,
      state: pr.state,
      isDraft: pr.isDraft,
      author: { login: 'ada', avatarUrl: '' },
      headRefName: pr.headRefName,
      headRefOid: '1'.repeat(40),
      headRepository: { name: 'demo' },
      headRepositoryOwner: { login: 'octocat' },
      isCrossRepository: false,
      baseRefName: pr.baseRefName,
      reviewDecision: pr.reviewDecision,
      mergeable: 'MERGEABLE',
      additions: 12,
      deletions: 3,
      changedFiles: 1,
      createdAt: now,
      updatedAt: now,
      url: `https://github.com/octocat/demo/pull/${pr.number}`,
      body: pr.body,
      bodyHTML: `<p>${pr.body}</p>`,
      comments: {
        nodes: pr.comments.map((c, idx) => ({
          author: { login: c.author, avatarUrl: '' },
          createdAt: now,
          url: `https://github.com/octocat/demo/pull/${pr.number}#issuecomment-${idx + 1}`,
          body: c.body,
          bodyHTML: `<p>${c.body}</p>`,
        })),
      },
      reviews: {
        nodes: pr.reviews.map((r, idx) => ({
          author: { login: r.author, avatarUrl: '' },
          state: r.state,
          body: r.body,
          submittedAt: now,
          url: `https://github.com/octocat/demo/pull/${pr.number}#pullrequestreview-${idx + 1}`,
        })),
      },
      latestReviews: {
        nodes: pr.reviews.map((r) => ({
          author: { login: r.author, avatarUrl: '' },
          state: r.state,
        })),
      },
      reviewRequests: {
        nodes: pr.requestedReviewers.map((login) => ({
          requestedReviewer: { __typename: 'User', login, avatarUrl: '' },
        })),
      },
      assignees: { nodes: pr.assignees.map((login) => ({ login, avatarUrl: '' })) },
      labels: { nodes: pr.labels.map((name) => ({ name, color: 'd73a4a' })) },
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
    }
  }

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

      if (url === '/user') return json(200, { login: 'ada' })
      if (url === '/graphql' && method === 'POST') {
        const query = parsed.query ?? ''
        const num = Number(parsed.variables?.number ?? 0)
        if (query.includes('markPullRequestReadyForReview(')) {
          const inputObj = (parsed.variables?.pullRequestId ?? '') as string
          const match = /^PR_kwDOpr(\d+)$/.exec(String(inputObj))
          const targetNum = match ? Number(match[1]) : Number.NaN
          const pr = state.prs.get(targetNum)
          if (!pr) {
            return json(200, { errors: [{ message: `Could not resolve to a node with the global id of '${inputObj}'.` }] })
          }
          pr.isDraft = false
          return json(200, { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } })
        }
        if (query.includes('pullRequests(states:')) {
          const states = Array.isArray(parsed.variables?.states)
            ? (parsed.variables.states as string[])
            : ['OPEN']
          const nodes = [...state.prs.values()]
            .filter((pr) => states.includes(pr.state))
            .map((pr) => prGraphql(pr.number))
          return json(200, { data: { repository: { pullRequests: { nodes } } } })
        }
        if (query.includes('search(query:')) {
          const q = String(parsed.variables?.q ?? '')
          if (q.includes('review-requested:@me')) {
            return json(200, { data: { search: { nodes: [] } } })
          }
          const nodes = [...state.prs.values()]
            .filter((pr) => {
              if (q.includes('is:closed') && pr.state !== 'CLOSED') return false
              if (q.includes('is:merged') && pr.state !== 'MERGED') return false
              if (q.includes('is:open') && pr.state !== 'OPEN') return false
              return true
            })
            .map((pr) => prGraphql(pr.number))
          return json(200, { data: { search: { nodes } } })
        }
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

      if (url === '/repos/octocat/demo/pulls' && method === 'POST') {
        const num = state.nextPrNumber++
        state.prs.set(num, {
          number: num,
          title: String(parsed.title ?? ''),
          body: String(parsed.body ?? ''),
          state: 'OPEN',
          isDraft: Boolean(parsed.draft),
          headRefName: String(parsed.head ?? ''),
          baseRefName: String(parsed.base ?? ''),
          reviewDecision: '',
          labels: [],
          assignees: [],
          requestedReviewers: [],
          comments: [],
          reviews: [],
        })
        return json(201, { number: num })
      }

      const prReviewersMatch = /^\/repos\/octocat\/demo\/pulls\/(\d+)\/requested_reviewers$/.exec(url)
      if (prReviewersMatch && method === 'POST') {
        const pr = state.prs.get(Number(prReviewersMatch[1]))
        if (!pr) return json(404, { message: 'Not found' })
        if (Array.isArray(parsed.reviewers)) pr.requestedReviewers.push(...parsed.reviewers.map(String))
        return json(201, { number: pr.number })
      }

      const issueAssigneesMatch = /^\/repos\/octocat\/demo\/issues\/(\d+)\/assignees$/.exec(url)
      if (issueAssigneesMatch && method === 'POST') {
        const pr = state.prs.get(Number(issueAssigneesMatch[1]))
        if (pr && Array.isArray(parsed.assignees)) pr.assignees.push(...parsed.assignees.map(String))
        return json(201, { number: Number(issueAssigneesMatch[1]) })
      }

      const issueLabelsMatch = /^\/repos\/octocat\/demo\/issues\/(\d+)\/labels$/.exec(url)
      if (issueLabelsMatch && method === 'POST') {
        const pr = state.prs.get(Number(issueLabelsMatch[1]))
        if (pr && Array.isArray(parsed.labels)) pr.labels.push(...parsed.labels.map(String))
        return json(200, [])
      }

      const commentMatch = /^\/repos\/octocat\/demo\/issues\/(\d+)\/comments$/.exec(url)
      if (commentMatch && method === 'POST') {
        const num = Number(commentMatch[1])
        const issue = state.issues.get(num)
        if (issue) {
          issue.comments.push({ author: 'ada', body: String(parsed.body ?? '') })
          return json(201, { id: issue.comments.length })
        }
        const pr = state.prs.get(num)
        if (pr) {
          pr.comments.push({ author: 'ada', body: String(parsed.body ?? '') })
          return json(201, { id: pr.comments.length })
        }
        return json(404, { message: 'Not found' })
      }

      const reviewMatch = /^\/repos\/octocat\/demo\/pulls\/(\d+)\/reviews$/.exec(url)
      if (reviewMatch && method === 'POST') {
        const pr = state.prs.get(Number(reviewMatch[1]))
        if (!pr) return json(404, { message: 'Not found' })
        const event = String(parsed.event ?? 'COMMENT')
        const mappedState =
          event === 'APPROVE' ? 'APPROVED' : event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED'
        pr.reviews.push({ author: 'ada', state: mappedState, body: String(parsed.body ?? '') })
        if (event === 'APPROVE') pr.reviewDecision = 'APPROVED'
        else if (event === 'REQUEST_CHANGES') pr.reviewDecision = 'CHANGES_REQUESTED'
        return json(200, { id: pr.reviews.length })
      }

      const patchPrMatch = /^\/repos\/octocat\/demo\/pulls\/(\d+)$/.exec(url)
      if (patchPrMatch && method === 'PATCH') {
        const pr = state.prs.get(Number(patchPrMatch[1]))
        if (!pr) return json(404, { message: 'Not found' })
        if (pr.state === 'MERGED') return json(422, { message: 'Pull request is already merged.' })
        if (parsed.state === 'closed') pr.state = 'CLOSED'
        else if (parsed.state === 'open') pr.state = 'OPEN'
        return json(200, { number: pr.number })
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
        const pr = state.prs.get(num)
        if (pr) pr.state = 'MERGED'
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

async function createBot(botsPage: LaunchedApp['page'], name: string, about: string): Promise<void> {
  await botsPage.getByTestId('bots-pane').waitFor()
  await botsPage.getByTestId('bots-new').click()
  const dialog = botsPage.getByRole('dialog', { name: 'New bot' })
  await dialog.waitFor()
  await dialog.getByLabel('Name').fill(name)
  await dialog.getByLabel('About').fill(about)
  await dialog.getByRole('button', { name: 'Create bot' }).click()
  await botsPage.getByTestId('bot-chat-title').getByText(name).waitFor()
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
      { name: 'list_pull_requests', args: { repoPath: fixture.dir, state: 'open' } },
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

    const botsPage = await openBotsWindow(app)
    await createBot(botsPage, 'Inspector Bot', 'Inspect repositories and issues.')
    await botsPage.getByTestId('bot-input').fill('Inspect the repo and issue #7')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'All read inspections completed.' }).waitFor()

    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(toolOutputs.list_repositories).toContain(fixture.dir)
    expect(toolOutputs.git_status).toContain('dirty.md')
    expect(toolOutputs.git_list_branches).toContain('feature/alpha')
    expect(toolOutputs.git_list_tags).toContain('v0.1.0')
    expect(toolOutputs.git_search_history).toContain('Add alpha feature')
    expect(toolOutputs.git_show_commit).toContain('+alpha value')
    expect(toolOutputs.view_issue).toContain('Broken login button')
    expect(toolOutputs.view_issue).toContain('Reproduced locally.')
    expect(toolOutputs.list_pull_requests).toContain('#12 [open] Fix login handler')
    expect(toolOutputs.list_pull_requests).toContain('fix/login -> main')
    expect(toolOutputs.list_workflow_runs).toContain('CI #48')
    expect(toolOutputs.list_workflow_runs).toContain('id: 9001')
    expect(toolOutputs.list_workflow_runs).toContain('feature/alpha')
    expect(toolOutputs.list_workflow_runs).not.toContain('id: 9000')
    expect(toolOutputs.view_workflow_run).toContain('unit-tests')
    expect(toolOutputs.view_workflow_run).toContain('ubuntu-latest-4')
    expect(toolOutputs.view_workflow_run).toContain('Run vitest')
    expect(toolOutputs.view_workflow_run).toContain('completed (failure)')

    // Tool-call chips are hidden by default until revealed, and then visibly attribute each call to the bot.
    expect(await botsPage.getByTestId('bot-tool').count()).toBe(0)
    await botsPage.getByTestId('bot-toggle-traces').click()
    const actors = await botsPage.getByTestId('bot-tool-actor').allInnerTexts()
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

    const stripUserWrapper = (text: string) =>
      text.replace(/^\[Message from (?:the user|user "[^"\]]+"):\]\n\n/, '')

    let callSeq = 0
    const endpoint = await startMultiTurnAi((req) => {
      const userText = stripUserWrapper(req.lastUser)
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        if (last.text.includes('did not allow')) return `DENIED:${userText}`
        return `OK:${userText}:${last.text.replace(/\s+/g, ' ').slice(0, 80)}`
      }
      if (userText.startsWith('COMMENT:')) {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'comment_on_issue',
          args: { repoPath: fixture.dir, issue: 7, body: userText.slice('COMMENT:'.length) },
        }
      }
      if (userText.startsWith('LABEL:')) {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'label_issue',
          args: { repoPath: fixture.dir, issue: 7, add: [userText.slice('LABEL:'.length)] },
        }
      }
      if (userText.startsWith('CREATE:')) {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'create_issue',
          args: { repoPath: fixture.dir, title: userText.slice('CREATE:'.length), body: 'Opened by bot.' },
        }
      }
      if (userText.startsWith('DELETE:')) {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'delete_issue',
          args: { repoPath: fixture.dir, issue: Number(userText.slice('DELETE:'.length)) },
        }
      }
      if (userText === 'CREATE_PR') {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'create_pull_request',
          args: {
            repoPath: fixture.dir,
            title: 'Draft bot PR',
            head: 'feat/bot-pr',
            base: 'main',
            body: 'Created by Release Bot.',
            draft: true,
            reviewers: ['linus'],
            labels: ['enhancement'],
          },
        }
      }
      if (userText === 'READY_PR') {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'mark_pull_request_ready_for_review',
          args: { repoPath: fixture.dir, number: 13 },
        }
      }
      if (userText === 'COMMENT_PR') {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'comment_on_pull_request',
          args: { repoPath: fixture.dir, number: 13, body: 'Ready for CI check.' },
        }
      }
      if (userText === 'REVIEW_PR') {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'review_pull_request',
          args: { repoPath: fixture.dir, number: 13, event: 'APPROVE', body: 'LGTM.' },
        }
      }
      if (userText === 'CLOSE_PR') {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'set_pull_request_state',
          args: { repoPath: fixture.dir, number: 13, state: 'closed' },
        }
      }
      if (userText === 'MERGE_PR') {
        return {
          type: 'tool_call',
          id: `act-${++callSeq}`,
          name: 'merge_pull_request',
          args: { repoPath: fixture.dir, number: 12, method: 'squash' },
        }
      }
      if (userText === 'OPEN_README') {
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

    let botsPage = await openBotsWindow(app)
    await createBot(botsPage, 'Release Bot', 'Help manage issues and PRs.')

    // 1. comment_on_issue executes directly without approval prompt.
    await botsPage.getByTestId('bot-input').fill('COMMENT:posted-without-prompt')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:COMMENT:posted-without-prompt' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.issues.get(7)!.comments.some((c) => c.body === 'posted-without-prompt')).toBe(true)

    // 2. label_issue executes directly without prompting.
    await botsPage.getByTestId('bot-input').fill('LABEL:triaged')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:LABEL:triaged' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.issues.get(7)!.labels).toContain('triaged')

    await botsPage.getByTestId('bot-input').fill('LABEL:priority')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:LABEL:priority' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.issues.get(7)!.labels).toContain('priority')

    // 3. Create issue, delete issue, merge PR, and open file in editor (all unprompted).
    await botsPage.getByTestId('bot-input').fill('CREATE:Bot follow-up')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:CREATE:Bot follow-up' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.issues.get(8)?.title).toBe('Bot follow-up')

    await botsPage.getByTestId('bot-input').fill('DELETE:8')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Deleted github issue #8: Bot follow-up' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.issues.has(8)).toBe(false)

    await botsPage.getByTestId('bot-input').fill('CREATE_PR')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:CREATE_PR' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.prs.get(13)).toMatchObject({
      title: 'Draft bot PR',
      isDraft: true,
      requestedReviewers: ['linus'],
      labels: ['enhancement'],
    })

    await botsPage.getByTestId('bot-input').fill('READY_PR')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:READY_PR' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.prs.get(13)?.isDraft).toBe(false)

    await botsPage.getByTestId('bot-input').fill('COMMENT_PR')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:COMMENT_PR' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.prs.get(13)?.comments.some((c) => c.body === 'Ready for CI check.')).toBe(true)

    await botsPage.getByTestId('bot-input').fill('REVIEW_PR')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:REVIEW_PR' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.prs.get(13)?.reviewDecision).toBe('APPROVED')

    await botsPage.getByTestId('bot-input').fill('CLOSE_PR')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:CLOSE_PR' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.prs.get(13)?.state).toBe('CLOSED')

    await botsPage.getByTestId('bot-input').fill('MERGE_PR')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:MERGE_PR' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(fakeGh.state.mergedPrs).toEqual([{ number: 12, method: 'squash' }])

    await botsPage.getByTestId('bot-input').fill('OPEN_README')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:OPEN_README' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    const openedPaths = await fs.readFile(path.join(userDataDir, 'opened-paths.txt'), 'utf8')
    expect(openedPaths).toContain(path.join(await fs.realpath(fixture.dir), 'README.md'))

    // 4. Activity log -> Bots shows all executed actions with bot attribution.
    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()
    await page.getByRole('radio', { name: 'Bots', exact: true }).click()
    await expect.poll(() => page.getByTestId('activity-entry').count()).toBeGreaterThanOrEqual(11)
    const activityText = (await page.getByTestId('activity-entry').allInnerTexts()).join('\n')
    expect(activityText).toContain('Bot (Release Bot): Comment on issue')
    expect(activityText).toContain('Bot (Release Bot): Label issue')
    expect(activityText).toContain('Bot (Release Bot): Create issue')
    expect(activityText).toContain('Bot (Release Bot): Delete issue')
    expect(activityText).toContain('Bot (Release Bot): Create pull request')
    expect(activityText).toContain('Bot (Release Bot): Mark pull request ready for review')
    expect(activityText).toContain('Bot (Release Bot): Comment on pull request')
    expect(activityText).toContain('Bot (Release Bot): Review pull request')
    expect(activityText).toContain('Bot (Release Bot): Set pull request state')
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
    botsPage = await openBotsWindow(app)
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Release Bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Release Bot').waitFor()

    await botsPage.getByTestId('bot-input').fill('LABEL:after-restart')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OK:LABEL:after-restart' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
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

    const botsPage = await openBotsWindow(app)
    await createBot(botsPage, 'Commit Bot', 'Stage and commit changes when approved.')
    await botsPage.getByTestId('bot-input').fill('Stage and commit bot-note.txt')
    await botsPage.getByTestId('bot-input').press('Enter')

    // git_stage and git_commit run without approval prompts in full access mode.
    const reply = botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Commit completed:' })
    await reply.waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    const replyText = await reply.innerText()
    expect(replyText).toContain('Profile Bot Author')
    expect(replyText).toContain('profile-bot-author@example.com')

    const headIdentity = fixture.git(['log', '-1', '--format=%an|%ae|%cn|%ce|%s']).trim()
    expect(headIdentity).toBe('Profile Bot Author|profile-bot-author@example.com|Profile Bot Author|profile-bot-author@example.com|Add bot note')
  })
})
