/**
 * Bitbucket Cloud through its REST API, with the API token the user already
 * has for it: the service says one token serves both its API and git, so the
 * one git keeps for pushing over HTTPS is asked of git, used for the call at
 * hand, and kept nowhere. What the API answers is what its own definition of
 * itself says it does.
 */
import { execFile } from 'node:child_process'
import { logProcess } from './log'
import * as core from '@opengit/core/git'
import type { BitbucketApi } from '../shared/api'
import { bitbucketRepo, bitbucketSlug, pullRequestListPath, pullRequestQuery, type BitbucketRepo } from '../shared/bitbucket'
import type { ForgeConnection, PullRequest, PullRequestCollaborator } from '../shared/types'
import { gathered } from './concurrency'

/** Where the API is answered: the service's own address, unless set otherwise, as the tests do for a stand-in. */
const API = process.env.OPENGIT_BITBUCKET_API_URL ?? 'https://api.bitbucket.org/2.0'

const SIGN_IN =
  'Sign in to Bitbucket: store an API token for https://bitbucket.org where git keeps credentials, as for pushing over HTTPS (`git credential approve` does), with the scope read:pullrequest:bitbucket.'

/** An account as the API tells of one. */
interface BitbucketAccount {
  uuid?: string
  display_name?: string
  links?: { avatar?: { href?: string } } | null
}

/** One end of a pull request: the branch, the commit and the repository it is on. */
interface BitbucketEndpoint {
  branch?: { name?: string } | null
  commit?: { hash?: string } | null
  repository?: { full_name?: string } | null
}

/** A participant: one who reviews or has commented, and whether they approved. */
interface BitbucketParticipant {
  user?: BitbucketAccount | null
  role?: string
  approved?: boolean
  state?: string | null
}

/** A pull request as the API's definition has it. */
interface BitbucketPullRequest {
  id: number
  title?: string
  description?: string
  summary?: { raw?: string } | null
  state: string
  author?: BitbucketAccount | null
  source?: BitbucketEndpoint
  destination?: BitbucketEndpoint
  created_on?: string
  updated_on?: string
  draft?: boolean
  participants?: BitbucketParticipant[] | null
  links?: { html?: { href?: string } } | null
}

const when = (time: string | undefined): number => (time ? Date.parse(time) : 0)
const branch = (end: BitbucketEndpoint | undefined): string => end?.branch?.name ?? ''

/** A pull request as the app shows one. `me` is the signed-in user's id, as the service names them. */
export function toPullRequest(request: BitbucketPullRequest, me: string): PullRequest {
  // The list of reviewers is had on a pull request's own address alone; who reviews is in its participants everywhere.
  const reviewers = (request.participants ?? []).filter((participant) => participant.role === 'REVIEWER')
  const votes = reviewers.map((reviewer) => reviewer.state || (reviewer.approved ? 'approved' : ''))
  const authorUuid = request.author?.uuid
  const authorNameLower = (request.author?.display_name ?? '').toLowerCase()
  const collaboratorsMap = new Map<string, PullRequestCollaborator>()
  for (const participant of reviewers) {
    const user = participant.user
    if (!user) continue
    if (authorUuid && user.uuid === authorUuid) continue
    const login = user.display_name?.trim()
    if (!login || (!authorUuid && login.toLowerCase() === authorNameLower)) continue
    const key = user.uuid || login.toLowerCase()
    const avatarUrl = user.links?.avatar?.href?.trim() ?? ''
    const existing = collaboratorsMap.get(key)
    if (!existing) collaboratorsMap.set(key, { login, avatarUrl })
    else if (!existing.avatarUrl && avatarUrl) existing.avatarUrl = avatarUrl
  }
  return {
    number: request.id,
    title: request.title ?? '',
    body: request.description ?? request.summary?.raw ?? '',
    state: request.state === 'OPEN' ? 'open' : request.state === 'MERGED' ? 'merged' : 'closed',
    draft: request.draft === true,
    author: request.author?.display_name ?? 'unknown',
    authorAvatarUrl: request.author?.links?.avatar?.href ?? '',
    head: { label: branch(request.source), ref: branch(request.source), sha: request.source?.commit?.hash ?? '', repo: request.source?.repository?.full_name ?? '' },
    base: { label: branch(request.destination), ref: branch(request.destination), sha: request.destination?.commit?.hash ?? '', repo: request.destination?.repository?.full_name ?? '' },
    url: request.links?.html?.href ?? '',
    createdAt: when(request.created_on),
    updatedAt: when(request.updated_on),
    isAuthor: request.author?.uuid === me,
    // Waiting on the signed-in user: a reviewer who has neither approved nor asked for changes.
    isReviewer: reviewers.some((reviewer) => reviewer.user?.uuid === me && !reviewer.approved && reviewer.state !== 'changes_requested'),
    reviewDecision: votes.includes('changes_requested')
      ? 'CHANGES_REQUESTED'
      : reviewers.length > 0 && votes.every((vote) => vote === 'approved')
        ? 'APPROVED'
        : votes.some((vote) => vote !== 'approved')
          ? 'REVIEW_REQUIRED'
          : '',
    // Whether it merges cleanly and how its checks stand are other resources, not asked for here.
    mergeable: 'UNKNOWN',
    checks: 'NONE',
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    ...(collaboratorsMap.size > 0 ? { collaborators: [...collaboratorsMap.values()] } : {}),
    hasReviewers: reviewers.length > 0,
  }
}

/** What `git credential fill` answered, by its fields. Pure. */
export function parseCredential(stdout: string): { username: string; password: string } {
  const field = (name: string): string => new RegExp(`^${name}=(.*)$`, 'm').exec(stdout)?.[1] ?? ''
  return { username: field('username'), password: field('password') }
}

/** Why git could not give a credential, from what it wrote: each way it has of saying that nothing is stored and nobody may be asked. */
export function gitFailure(written: string): string {
  if (/unable to get (?:password|username) from user|could not read (?:Username|Password)|interactivity has been disabled|terminal prompts disabled/i.test(written)) return SIGN_IN
  return written.trim().split('\n')[0] || 'git could not give a credential.'
}

/** What the API answered when it refused, as the API tells it: `{ error: { message } }`. Pure. */
export function refusal(status: number, body: unknown, statusText: string): string {
  const message = (body as { error?: { message?: unknown } } | null)?.error?.message
  if (status === 401) return SIGN_IN
  if (status === 403) return 'Bitbucket refused: the API token has not the scope this needs, read:pullrequest:bitbucket, or write:pullrequest:bitbucket to open one.'
  return `Bitbucket answered ${status}: ${typeof message === 'string' ? message : statusText}`
}

/** Ask the API once. */
async function call<T>(path: string, auth: string, init: RequestInit = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(API + path, { ...init, headers: { Authorization: auth, Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) }, signal: AbortSignal.timeout(30_000) })
  } catch (error) {
    throw new Error(`Bitbucket could not be reached: ${(error as Error).message}`)
  }
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw new Error(refusal(response.status, body, response.statusText))
  return body as T
}

export function createBitbucketApi(context: { gitPath: () => string }): BitbucketApi {
  const signedIn = new Map<string, { me: { uuid: string; name: string }; at: number }>()
  const tokens = new Map<string, { token: { username: string; password: string }; at: number }>()

  /** The token git keeps for the service. Git may ask its helpers, but nobody: no prompt, on any terms. */
  const askGit = (repoPath: string): Promise<{ username: string; password: string }> =>
    new Promise((resolve, reject) => {
      const startedAt = Date.now()
      const child = execFile(
        context.gitPath(),
        ['-c', 'core.askPass=', '-c', 'credential.interactive=false', 'credential', 'fill'],
        { cwd: repoPath, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' }, timeout: 20_000, windowsHide: true },
        (error, stdout, stderr) => {
          // What git answers is the username and the password: never written down.
          logProcess('bitbucket', context.gitPath(), ['credential', 'fill'], { startedAt, error, stderr, cwd: repoPath, stdoutSecret: true })
          if (error) reject(new Error(gitFailure(`${stderr}\n${stdout}`)))
          else resolve(parseCredential(stdout))
        },
      )
      child.stdin?.on('error', () => undefined)
      child.stdin?.end('protocol=https\nhost=bitbucket.org\n\n')
    })

  /** Asked of git once in a while for a repository where it answered with a token; where it did not, it is asked again each time. */
  async function token(repoPath: string): Promise<{ username: string; password: string }> {
    const cached = tokens.get(repoPath)
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.token
    const found = await askGit(repoPath)
    if (found.password) tokens.set(repoPath, { token: found, at: Date.now() })
    return found
  }

  /** Who a token is signed in as, asked of the service once in a while. */
  const meOf = async (auth: string): Promise<{ uuid: string; name: string }> => {
    const cached = signedIn.get(auth)
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.me
    const user = await call<BitbucketAccount & { account_id?: string }>('/user', auth)
    if (!user.uuid) throw new Error('Bitbucket did not say who is signed in.')
    const me = { uuid: user.uuid, name: user.display_name ?? user.account_id ?? '' }
    signedIn.set(auth, { me, at: Date.now() })
    return me
  }

  /** The repository on the service and the token for it, or why not. */
  const connect = async (repoPath: string): Promise<ForgeConnection & { repo: BitbucketRepo | null; auth: string | null }> => {
    const repo = await core.openRepo(repoPath).then(async (opened) => {
      if (!opened) return null
      const remotes = await core.listRemotes(opened)
      return bitbucketRepo((remotes.find((remote) => remote.isDefault) ?? remotes[0])?.fetchUrl ?? '')
    })
    // Not on the service: said so before anything is asked of git, as it would be for every other repository.
    if (!repo) return { ready: false, reason: 'Available for repositories on Bitbucket.', slug: null, login: '', repo: null, auth: null }
    const connection = { slug: bitbucketSlug(repo), repo }
    const found = await token(repoPath).catch((error: Error) => ({ error }))
    if ('error' in found) return { ...connection, ready: false, login: '', reason: found.error.message, auth: null }
    if (!found.password) return { ...connection, ready: false, login: '', reason: SIGN_IN, auth: null }
    const auth = `Basic ${Buffer.from(`${found.username}:${found.password}`).toString('base64')}`
    const me = await meOf(auth).catch((error: Error) => ({ error }))
    if ('error' in me) return { ...connection, ready: false, login: '', reason: me.error.message, auth: null }
    return { ...connection, ready: true, login: me.name, reason: '', auth }
  }
  const connected = async (repoPath: string): Promise<{ repo: BitbucketRepo; auth: string }> => {
    const connection = await connect(repoPath)
    if (!connection.repo || !connection.auth) throw new Error(connection.reason || 'This repository is not hosted on Bitbucket.')
    return { repo: connection.repo, auth: connection.auth }
  }
  const path = (repo: BitbucketRepo): string => `/repositories/${encodeURIComponent(repo.workspace)}/${encodeURIComponent(repo.slug)}/pullrequests`

  return {
    async connection(repoPath) {
      const { repo: _repo, auth: _auth, ...connection } = await connect(repoPath)
      return connection
    },

    async listPullRequests(repoPath, filter) {
      const { repo, auth } = await connected(repoPath)
      const me = await meOf(auth)
      const page = await call<{ values?: BitbucketPullRequest[] | null }>(pullRequestListPath(repo, pullRequestQuery(filter, me.uuid)), auth)
      return (page.values ?? []).map((request) => toPullRequest(request, me.uuid))
    },

    async createPullRequest(repoPath, input) {
      const { repo, auth } = await connected(repoPath)
      // Every input as the API takes it: the branches by name, and no more than is asked for.
      const request = await call<BitbucketPullRequest>(path(repo), auth, {
        method: 'POST',
        body: JSON.stringify({ title: input.title, description: input.body, source: { branch: { name: input.head } }, destination: { branch: { name: input.base } }, draft: input.draft }),
      })
      return toPullRequest(request, (await meOf(auth)).uuid)
    },

    /** The open pull requests of several repositories, for the Launchpad. */
    async listPullRequestsAcross(repoPaths) {
      return gathered(repoPaths, async (repoPath) => {
        const { repo, auth } = await connected(repoPath)
        const me = await meOf(auth)
        return ((await call<{ values?: BitbucketPullRequest[] | null }>(pullRequestListPath(repo, { q: '', state: 'OPEN' }), auth)).values ?? []).map((request) => toPullRequest(request, me.uuid))
      })
    },
  }
}
