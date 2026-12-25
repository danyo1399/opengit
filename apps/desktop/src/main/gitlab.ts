/**
 * GitLab through the user's own `glab` CLI, the way GitHub is reached through
 * `gh`: opengit never handles a token, `glab` brings its own login, for
 * gitlab.com and for any GitLab server it is signed in to. A repository is
 * named for it by its full address. What `glab` prints as JSON is what the
 * GitLab API's entities hold, under the API's own names.
 */
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { logProcess } from './log'
import * as core from '@opengit/core/git'
import type { GitLabApi } from '../shared/api'
import type { ForgeConnection, Issue, IssueAssigneeOption, IssueCreateProgress, IssueDetails, IssueLabelOption, PullRequest, PullRequestCollaborator, UpdateIssueInput } from '../shared/types'
import {
  MAX_ISSUE_IMAGES,
  defaultIssueImageAlt,
  detectIssueImageMimeType,
  embedUploadedIssueImages,
  sanitizeIssueImageFilename,
  uniqueIssueImageFilename,
  validateIssueImage,
} from '../shared/issueImages'
import { gitlabHostOf, gitlabRepo, mergeRequestListArgs, type GitLabQuery } from '../shared/gitlab'
import { findExecutable } from './tooling'
import { gathered } from './concurrency'

/** A user as GitLab tells of one. */
interface GitLabUser {
  username: string
  name?: string
  avatar_url?: string
}

/** A merge request as `glab` prints it: by `iid` within its project. */
interface GitLabMergeRequest {
  iid: number
  title: string
  state: string
  draft?: boolean
  description?: string
  author?: GitLabUser | null
  assignees?: GitLabUser[] | null
  reviewers?: GitLabUser[] | null
  labels?: unknown
  milestone?: { title?: string } | null
  source_branch: string
  target_branch: string
  sha?: string
  created_at: string
  updated_at: string
  web_url: string
  detailed_merge_status?: string
  has_conflicts?: boolean
  pipeline?: { status?: string } | null
  head_pipeline?: { status?: string } | null
}

/** An issue as `glab` prints it, with the notes on it when asked for those: under `Notes`, a name Go gives the field. */
interface GitLabIssue {
  iid: number
  title: string
  state: string
  description?: string
  author?: GitLabUser | null
  assignees?: GitLabUser[] | null
  labels?: unknown
  created_at: string
  updated_at: string
  closed_at?: string | null
  web_url: string
  user_notes_count?: number
  upvotes?: number
  Notes?: GitLabNote[] | null
  notes?: GitLabNote[] | null
}

interface GitLabNote {
  id: number
  body: string
  author?: GitLabUser | null
  created_at: string
  system?: boolean
}

const when = (time: string | undefined): number => (time ? Date.parse(time) : 0)
const usernames = (users: GitLabUser[] | null | undefined): string[] => (users ?? []).map((user) => user.username)

/** The outcome of a pipeline, as the checks of a pull request are named. */
function checksOf(request: GitLabMergeRequest): PullRequest['checks'] {
  const status = request.head_pipeline?.status ?? request.pipeline?.status
  if (!status) return 'NONE'
  if (status === 'success') return 'SUCCESS'
  if (status === 'failed' || status === 'canceled') return 'FAILURE'
  if (['running', 'pending', 'created', 'waiting_for_resource', 'preparing', 'scheduled'].includes(status)) return 'PENDING'
  return 'NONE'
}

/** The project a merge request is on, by its path as the service names it (`acme/widget`), read from the request's own address. */
const projectOf = (request: GitLabMergeRequest): string => /^https?:\/\/[^/]+\/(.+?)(?:\/-\/|$)/.exec(request.web_url)?.[1] ?? ''

/** A merge request as the pull request it is to the app: another name for a change proposed from one branch into another. */
export function toPullRequest(request: GitLabMergeRequest, login: string): PullRequest {
  const project = projectOf(request)
  const mergeable = request.has_conflicts ? 'CONFLICTING' : request.detailed_merge_status === 'mergeable' ? 'MERGEABLE' : 'UNKNOWN'
  const author = request.author?.username ?? 'unknown'
  const authorLower = author.toLowerCase()
  const labels = labelNames(request.labels)
  const milestone = request.milestone?.title?.trim() || undefined
  const assignees = usernames(request.assignees)
  const collaboratorsMap = new Map<string, PullRequestCollaborator>()
  for (const user of [...(request.reviewers ?? []), ...(request.assignees ?? [])]) {
    const name = user.username?.trim()
    if (!name || name.toLowerCase() === authorLower) continue
    const existing = collaboratorsMap.get(name.toLowerCase())
    const avatarUrl = user.avatar_url?.trim() ?? ''
    if (!existing) collaboratorsMap.set(name.toLowerCase(), { login: name, avatarUrl })
    else if (!existing.avatarUrl && avatarUrl) existing.avatarUrl = avatarUrl
  }
  const hasReviewers = (request.reviewers ?? []).length > 0
  return {
    number: request.iid,
    title: request.title,
    body: request.description ?? '',
    state: request.state === 'opened' ? 'open' : request.state === 'merged' ? 'merged' : 'closed',
    draft: request.draft === true,
    author,
    authorAvatarUrl: request.author?.avatar_url ?? '',
    head: { label: request.source_branch, ref: request.source_branch, sha: request.sha ?? '', repo: project },
    base: { label: request.target_branch, ref: request.target_branch, sha: '', repo: project },
    url: request.web_url,
    createdAt: when(request.created_at),
    updatedAt: when(request.updated_at),
    isAuthor: request.author?.username === login,
    isReviewer: usernames(request.reviewers).includes(login),
    reviewDecision: '',
    mergeable,
    checks: checksOf(request),
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    ...(labels.length > 0 ? { labels } : {}),
    ...(milestone ? { milestone } : {}),
    ...(assignees.length > 0 ? { assignees } : {}),
    ...(collaboratorsMap.size > 0 ? { collaborators: [...collaboratorsMap.values()] } : {}),
    hasReviewers,
  }
}

/** The names of an entity's labels, which GitLab gives as names; read from the details of one, where they come as objects. */
const labelNames = (labels: unknown): string[] =>
  Array.isArray(labels) ? labels.map((label) => (typeof label === 'string' ? label : typeof (label as { name?: unknown })?.name === 'string' ? (label as { name: string }).name : '')).filter(Boolean) : []

/** Label colors keyed by label name, when GitLab returned label objects with a hex color. */
function labelColorsOf(labels: unknown): Record<string, string> {
  const colors: Record<string, string> = {}
  if (!Array.isArray(labels)) return colors
  for (const label of labels) {
    if (!label || typeof label !== 'object') continue
    const name = (label as { name?: unknown }).name
    const color = (label as { color?: unknown }).color
    if (typeof name !== 'string' || !name || typeof color !== 'string') continue
    const clean = color.trim().replace(/^#/, '')
    if (/^[0-9a-fA-F]{6}$/.test(clean)) colors[name] = clean.toLowerCase()
  }
  return colors
}

/** Assignee avatar URLs keyed by username, when present on `users`. */
function assigneeAvatarsOf(users: GitLabUser[] | null | undefined): Record<string, string> {
  const avatars: Record<string, string> = {}
  for (const user of users ?? []) {
    if (user?.username && user.avatar_url) avatars[user.username] = user.avatar_url
  }
  return avatars
}

/** An issue as the app shows one. */
export function toIssue(issue: GitLabIssue): Issue {
  const labelColors = labelColorsOf(issue.labels)
  const assigneeAvatars = assigneeAvatarsOf(issue.assignees)
  return {
    number: issue.iid,
    title: issue.title,
    state: issue.state === 'opened' ? 'open' : 'closed',
    stateReason: null,
    author: issue.author?.username ?? 'unknown',
    authorAvatarUrl: issue.author?.avatar_url ?? '',
    url: issue.web_url,
    createdAt: when(issue.created_at),
    updatedAt: when(issue.updated_at),
    labels: labelNames(issue.labels),
    ...(Object.keys(labelColors).length > 0 ? { labelColors } : {}),
    assignees: usernames(issue.assignees),
    ...(Object.keys(assigneeAvatars).length > 0 ? { assigneeAvatars } : {}),
    ...(typeof issue.user_notes_count === 'number' ? { commentCount: issue.user_notes_count } : {}),
    ...(typeof issue.upvotes === 'number' ? { reactionCount: issue.upvotes } : {}),
  }
}

/**
 * Build the `glab issue update` CLI invocations needed to apply `input` relative to `current`.
 * Pure so unit tests can verify flag construction across title, description, labels, and assignees.
 */
export function issueUpdateCalls(
  repo: string,
  number: number,
  input: UpdateIssueInput,
  current: Pick<IssueDetails, 'labels' | 'assignees'>,
): string[][] {
  if (input.title !== undefined && !input.title.trim()) {
    throw new Error('Issue title cannot be empty.')
  }
  const calls: string[][] = []
  const args: string[] = ['issue', 'update', String(number), '--repo', repo]
  let hasMainChange = false

  if (input.title !== undefined) {
    args.push('--title', input.title.trim())
    hasMainChange = true
  }
  if (input.body !== undefined) {
    args.push('--description', input.body)
    hasMainChange = true
  }
  if (input.labels !== undefined) {
    const nextLabels = [...new Set(input.labels.map((item) => item.trim()).filter(Boolean))]
    const nextLower = new Set(nextLabels.map((item) => item.toLowerCase()))
    const curLower = new Set(current.labels.map((item) => item.toLowerCase()))
    const added = nextLabels.filter((item) => !curLower.has(item.toLowerCase()))
    const removed = current.labels.filter((item) => !nextLower.has(item.toLowerCase()))
    if (added.length > 0) {
      args.push('--label', added.join(','))
      hasMainChange = true
    }
    if (removed.length > 0) {
      args.push('--unlabel', removed.join(','))
      hasMainChange = true
    }
  }
  if (input.assignees !== undefined) {
    const nextAssignees = [...new Set(input.assignees.map((item) => item.trim()).filter(Boolean))]
    const nextLower = new Set(nextAssignees.map((item) => item.toLowerCase()))
    const curLower = new Set(current.assignees.map((item) => item.toLowerCase()))
    const added = nextAssignees.filter((item) => !curLower.has(item.toLowerCase()))
    const removed = current.assignees.filter((item) => !nextLower.has(item.toLowerCase()))
    if (nextAssignees.length === 0) {
      if (current.assignees.length > 0) {
        args.push('--unassign')
        hasMainChange = true
      }
    } else if (removed.length > 0) {
      calls.push(['issue', 'update', String(number), '--repo', repo, '--unassign'])
      args.push('--assignee', nextAssignees.join(','))
      hasMainChange = true
    } else if (added.length > 0) {
      args.push('--assignee', added.join(','))
      hasMainChange = true
    }
  }
  if (hasMainChange) calls.push(args)
  return calls
}

/** Build `glab api` arguments to delete a GitLab project issue via `DELETE projects/:id/issues/:iid`. Pure. */
export function gitlabIssueDeleteArgs(repo: string, number: number): string[] {
  const host = gitlabHostOf(repo)
  const projectPath = repo.replace(/^https?:\/\/[^/]+\//, '')
  return [
    'api',
    ...(host && host !== 'gitlab.com' ? ['--hostname', host] : []),
    '--method',
    'DELETE',
    `projects/${encodeURIComponent(projectPath)}/issues/${number}`,
  ]
}

/** Build `glab api` arguments to upload a file to a GitLab project's Markdown uploads endpoint. Pure. */
export function gitlabUploadArgs(repo: string, filePath: string): string[] {
  const host = gitlabHostOf(repo)
  const projectPath = repo.replace(/^https?:\/\/[^/]+\//, '')
  return [
    'api',
    ...(host && host !== 'gitlab.com' ? ['--hostname', host] : []),
    '--method',
    'POST',
    `projects/${encodeURIComponent(projectPath)}/uploads`,
    '--form',
    `file=@${filePath}`,
  ]
}

/** Extract the uploaded asset URL from GitLab's `POST /projects/:id/uploads` JSON response. Pure. */
export function parseGitLabUploadUrl(stdout: string): string {
  let parsed: { url?: unknown; full_path?: unknown; markdown?: unknown } | null = null
  try {
    parsed = JSON.parse(stdout) as { url?: unknown; full_path?: unknown; markdown?: unknown }
  } catch {
    parsed = null
  }
  if (typeof parsed?.url === 'string' && parsed.url.trim()) return parsed.url.trim()
  if (typeof parsed?.full_path === 'string' && parsed.full_path.trim()) return parsed.full_path.trim()
  if (typeof parsed?.markdown === 'string') {
    const match = /!\[[^\]]*\]\(([^)]+)\)/.exec(parsed.markdown)
    if (match?.[1]?.trim()) return match[1].trim()
  }
  throw new Error('GitLab did not return an upload URL for the image.')
}

/** Resolve project-relative GitLab upload URLs (`/uploads/...` or `/-/project/.../uploads/...`) to absolute URLs using the issue's `web_url`. Pure. */
export function resolveGitLabUploadUrls(markdown: string, webUrl: string): string {
  if (!markdown || !markdown.includes('/uploads/')) return markdown
  const match = /^(https?:\/\/[^/]+)(\/.+?)(?:\/-\/|$)/.exec(webUrl)
  if (!match) return markdown
  const origin = match[1]
  const projectBase = `${origin}${match[2]}`
  return markdown.replace(/(\]\()(\/(?:-\/project\/[^/\s)]+\/)?uploads\/[^)\s]+)(\))/g, (_whole, open: string, pathPart: string, close: string) => {
    const resolved = pathPart.startsWith('/-/project/') ? `${origin}${pathPart}` : `${projectBase}${pathPart}`
    return `${open}${resolved}${close}`
  })
}

/** An issue with what it says and what was said about it, for `login`. GitLab's own bookkeeping notes are left out, as they are in the discussion. */
export function toIssueDetails(issue: GitLabIssue, login: string): IssueDetails {
  const notes = issue.Notes ?? issue.notes ?? []
  const webUrl = issue.web_url ?? ''
  return {
    ...toIssue(issue),
    body: resolveGitLabUploadUrls(issue.description ?? '', webUrl),
    comments: notes
      .filter((note) => !note.system && typeof note.body === 'string')
      .map((note) => ({
        author: note.author?.username ?? 'unknown',
        createdAt: when(note.created_at),
        body: resolveGitLabUploadUrls(note.body, webUrl),
        url: webUrl + '#note_' + note.id,
      })),
    isAuthor: issue.author?.username === login,
    isAssignee: usernames(issue.assignees).includes(login),
  }
}

/** The servers `glab` is signed in to, and as who, from what `glab auth status --all --output json` answers. Pure. */
export function parseGlabHosts(json: string): Map<string, string | null> {
  const hosts = new Map<string, string | null>()
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return hosts
  }
  const listed = (parsed as { hosts?: unknown } | null)?.hosts
  if (!Array.isArray(listed)) return hosts
  for (const item of listed) {
    const host = (item as { host?: unknown })?.host
    if (typeof host !== 'string' || !host) continue
    const user = (item as { user?: unknown; state?: unknown })?.user
    hosts.set(host.toLowerCase(), (item as { state?: unknown })?.state === 'success' && typeof user === 'string' && user ? user : null)
  }
  return hosts
}

/** Path of the `glab` executable, resolved on first use. */
let cli: string | null = null

/** Run `glab` once, and keep both of what it writes: a request made is announced on the one or the other. */
function runGlab(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    execFile(cli!, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 45_000, windowsHide: true }, (error, stdout, stderr) => {
      logProcess('gitlab', cli!, args, { startedAt, error, stdout, stderr })
      // glab answers a failure on its stderr, with the line that matters first.
      if (error) reject(new Error((stderr || stdout || error.message).trim().split('\n').slice(0, 4).join('\n') || `glab ${args[0]} failed`))
      else resolve({ stdout, stderr })
    }).stdin?.end()
  })
}

/** Run `glab`, found first, and keep both of what it writes. */
async function glab(args: string[]): Promise<{ stdout: string; stderr: string }> {
  cli ??= await findExecutable('glab')
  if (!cli) throw new Error('The GitLab CLI (glab) is not installed. Install it from gitlab.com/gitlab-cli, then run "glab auth login".')
  return runGlab(args)
}

let hostCache: { hosts: Map<string, string | null>; at: number } | null = null

/** The servers `glab` is signed in to, asked of it once in a while: the answer tests each login. None known where it cannot be asked. */
async function signedInHosts(): Promise<Map<string, string | null>> {
  if (hostCache && Date.now() - hostCache.at < 5 * 60_000) return hostCache.hosts
  const hosts = await glab(['auth', 'status', '--all', '--output', 'json'])
    .then((output) => parseGlabHosts(output.stdout))
    .catch(() => new Map<string, string | null>())
  hostCache = { hosts, at: Date.now() }
  return hosts
}

/** The repository a local repository is on GitLab, by its full address, and the server it is on; null where it is not on one that counts. */
async function repoOf(repoPath: string): Promise<{ repo: string; host: string } | null> {
  const repo = await core.openRepo(repoPath)
  if (!repo) return null
  const remotes = await core.listRemotes(repo)
  const url = (remotes.find((remote) => remote.isDefault) ?? remotes[0])?.fetchUrl
  const address = url ? gitlabRepo(url) : null
  // gitlab.com is GitLab whoever is asked. Any other server counts once glab has said it is signed in to it.
  if (!address) return null
  const host = gitlabHostOf(address)
  if (host !== 'gitlab.com' && !(await signedInHosts()).has(host)) return null
  return { repo: address, host }
}

async function connect(repoPath: string): Promise<ForgeConnection & { repo: string | null }> {
  const found = await repoOf(repoPath)
  if (!found) return { ready: false, reason: 'Available for repositories on GitLab.', slug: null, login: '', repo: null }
  const login = (await signedInHosts()).get(found.host)
  if (!login) {
    return {
      ready: false,
      slug: found.repo,
      login: '',
      repo: found.repo,
      reason: (await findExecutable('glab'))
        ? `Sign in to ${found.host === 'gitlab.com' ? 'GitLab' : found.host}: run "glab auth login" in a terminal.`
        : 'Install the GitLab CLI (glab) and sign in to see merge requests.',
    }
  }
  return { ready: true, reason: '', slug: found.repo, login, repo: found.repo }
}

export interface GitLabContext {
  /** Told of image upload and creation progress when creating an issue. */
  onIssueCreateProgress?: (progress: IssueCreateProgress) => void
}

export function createGitLabApi(context: GitLabContext = {}): GitLabApi {
  /** The repository on GitLab and the user signed in there, or why not. */
  const connected = async (repoPath: string): Promise<{ repo: string; login: string }> => {
    const connection = await connect(repoPath)
    if (!connection.repo) throw new Error('This repository is not hosted on GitLab.')
    if (!connection.ready) throw new Error(connection.reason)
    return { repo: connection.repo, login: connection.login }
  }
  const listed = async <T>(kind: 'mr' | 'issue', repo: string, query: GitLabQuery): Promise<T[]> =>
    (JSON.parse((await glab(mergeRequestListArgs(repo, kind, query))).stdout) as T[]) ?? []
  /** The number of what was just made, read from its address in what `glab` wrote. */
  const madeNumber = (output: { stdout: string; stderr: string }, kind: 'merge_requests' | 'issues', what: string): number => {
    const written = `${output.stdout}\n${output.stderr}`
    const number = Number(new RegExp(`/-/${kind}/(\\d+)`).exec(written)?.[1] ?? Number.NaN)
    if (!Number.isInteger(number)) throw new Error(`The ${what} was created, but its number could not be read from: ${written.trim().split('\n')[0]}`)
    return number
  }
  const view = async (repoPath: string, number: number): Promise<IssueDetails> => {
    if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of an issue.`)
    const { repo, login } = await connected(repoPath)
    // Told what it says, and what was said about it.
    return toIssueDetails(JSON.parse((await glab(['issue', 'view', String(number), '--repo', repo, '--comments', '--output', 'json'])).stdout) as GitLabIssue, login)
  }

  return {
    async connection(repoPath) {
      const { repo: _repo, ...connection } = await connect(repoPath)
      return connection
    },

    async listMergeRequests(repoPath, query) {
      const { repo, login } = await connected(repoPath)
      return (await listed<GitLabMergeRequest>('mr', repo, query)).map((request) => toPullRequest(request, login))
    },

    async createMergeRequest(repoPath, input) {
      const { repo, login } = await connected(repoPath)
      // Every input given as a flag, as for a project without a local copy; and --yes for the one question it would ask.
      const output = await glab([
        'mr',
        'create',
        '--repo',
        repo,
        '--source-branch',
        input.head,
        '--target-branch',
        input.base,
        '--title',
        input.title,
        '--description',
        input.body,
        ...(input.draft ? ['--draft'] : []),
        '--yes',
      ])
      const request = JSON.parse((await glab(['mr', 'view', String(madeNumber(output, 'merge_requests', 'merge request')), '--repo', repo, '--output', 'json'])).stdout) as GitLabMergeRequest
      return toPullRequest(request, login)
    },

    async listIssues(repoPath, query) {
      const { repo } = await connected(repoPath)
      return (await listed<GitLabIssue>('issue', repo, query)).map(toIssue)
    },

    viewIssue: view,

    async createIssue(repoPath, input) {
      const { repo } = await connected(repoPath)
      const images = input.images ?? []
      let description = input.body
      if (images.length > 0) {
        if (images.length > MAX_ISSUE_IMAGES) {
          throw new Error(`At most ${MAX_ISSUE_IMAGES} images can be attached to an issue.`)
        }
        const decoded: { id: string; name: string; mimeType: string; bytes: Buffer; alt: string }[] = []
        for (const image of images) {
          const bytes = Buffer.from(image.data, 'base64')
          const mimeType = detectIssueImageMimeType(image.name, image.mimeType)
          const validationError = validateIssueImage({ name: image.name, mimeType: mimeType ?? '', sizeBytes: bytes.byteLength })
          if (validationError || !mimeType) {
            throw new Error(validationError ?? 'Unsupported image format.')
          }
          decoded.push({
            id: image.id,
            name: image.name,
            mimeType,
            bytes,
            alt: image.alt?.trim() || defaultIssueImageAlt(image.name),
          })
        }
        const tempDir = await fs.mkdtemp(join(tmpdir(), 'opengit-issue-images-'))
        try {
          const usedNames = new Set<string>()
          const uploaded: { id: string; alt: string; url: string }[] = []
          for (let index = 0; index < decoded.length; index++) {
            const item = decoded[index]
            context.onIssueCreateProgress?.({ repoPath, phase: 'uploading', current: index + 1, total: decoded.length, fileName: item.name })
            const fileName = uniqueIssueImageFilename(sanitizeIssueImageFilename(item.name, item.mimeType), usedNames)
            const filePath = join(tempDir, fileName)
            await fs.writeFile(filePath, item.bytes)
            const result = await glab(gitlabUploadArgs(repo, filePath))
            const url = parseGitLabUploadUrl(result.stdout)
            uploaded.push({ id: item.id, alt: item.alt, url })
          }
          description = embedUploadedIssueImages(input.body, uploaded)
          context.onIssueCreateProgress?.({ repoPath, phase: 'creating', current: decoded.length, total: decoded.length })
        } finally {
          await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
        }
      }
      const output = await glab([
        'issue',
        'create',
        '--repo',
        repo,
        '--title',
        input.title,
        '--description',
        description,
        ...(input.labels?.length ? ['--label', input.labels.join(',')] : []),
        ...(input.assignees?.length ? ['--assignee', input.assignees.join(',')] : []),
        '--yes',
      ])
      return view(repoPath, madeNumber(output, 'issues', 'issue'))
    },

    async commentOnIssue(repoPath, number, body) {
      const { repo } = await connected(repoPath)
      await view(repoPath, number)
      await glab(['issue', 'note', String(number), '--repo', repo, '--message', body])
      return view(repoPath, number)
    },

    async setIssueState(repoPath, number, state) {
      const { repo } = await connected(repoPath)
      await view(repoPath, number)
      await glab(['issue', state === 'closed' ? 'close' : 'reopen', String(number), '--repo', repo])
      return view(repoPath, number)
    },

    async updateIssue(repoPath, number, input) {
      if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of an issue.`)
      const { repo } = await connected(repoPath)
      const current = await view(repoPath, number)
      for (const args of issueUpdateCalls(repo, number, input, current)) {
        await glab(args)
      }
      return view(repoPath, number)
    },

    async deleteIssue(repoPath, number) {
      if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of an issue.`)
      const { repo } = await connected(repoPath)
      const snapshot = await view(repoPath, number)
      await glab(gitlabIssueDeleteArgs(repo, number))
      return snapshot
    },

    async issueEditOptions(repoPath, number) {
      if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of an issue.`)
      const { repo } = await connected(repoPath)
      const host = gitlabHostOf(repo)
      const projectPath = repo.replace(/^https?:\/\/[^/]+\//, '')
      const [rawLabels, rawMembers] = await Promise.all([
        glab(['label', 'list', '--repo', repo, '--output', 'json'])
          .then((output) => JSON.parse(output.stdout) as unknown)
          .catch(() => []),
        glab([
          'api',
          ...(host && host !== 'gitlab.com' ? ['--hostname', host] : []),
          `projects/${encodeURIComponent(projectPath)}/members/all?per_page=100`,
        ])
          .then((output) => JSON.parse(output.stdout) as unknown)
          .catch(() => []),
      ])
      const labels: IssueLabelOption[] = (Array.isArray(rawLabels) ? rawLabels : [])
        .filter((item): item is { name?: unknown; color?: unknown; description?: unknown } => Boolean(item) && typeof item === 'object')
        .filter((item): item is { name: string; color?: unknown; description?: unknown } => typeof item.name === 'string' && item.name.length > 0)
        .map((item) => {
          const clean = typeof item.color === 'string' ? item.color.trim().replace(/^#/, '') : ''
          const description = typeof item.description === 'string' ? item.description.trim() : ''
          return {
            name: item.name,
            ...(/^[0-9a-fA-F]{6}$/.test(clean) ? { color: clean.toLowerCase() } : {}),
            ...(description ? { description } : {}),
          }
        })
        .sort((a, b) => a.name.localeCompare(b.name))
      const assignees: IssueAssigneeOption[] = (Array.isArray(rawMembers) ? rawMembers : [])
        .filter((item): item is { username?: unknown; name?: unknown; avatar_url?: unknown } => Boolean(item) && typeof item === 'object')
        .filter((item): item is { username: string; name?: unknown; avatar_url?: unknown } => typeof item.username === 'string' && item.username.length > 0)
        .map((item) => ({
          id: item.username,
          label: item.username,
          ...(typeof item.name === 'string' && item.name.trim() && item.name.trim() !== item.username ? { secondary: item.name.trim() } : {}),
          ...(typeof item.avatar_url === 'string' && item.avatar_url ? { avatarUrl: item.avatar_url } : {}),
        }))
        .sort((a, b) => a.label.localeCompare(b.label))
      return {
        labels,
        assignees,
        singleAssignee: false,
        allowCustomLabels: true,
        allowCustomAssignees: true,
      }
    },

    /** The open merge requests of several repositories, for the Launchpad. */
    async listMergeRequestsAcross(repoPaths) {
      return gathered(repoPaths, async (repoPath) => {
        const connection = await connect(repoPath)
        if (!connection.ready || !connection.repo) return []
        return (await listed<GitLabMergeRequest>('mr', connection.repo, { state: 'opened', args: [], search: '', unsupported: [] })).map((request) => toPullRequest(request, connection.login))
      })
    },

    /** The open issues assigned to the signed-in user across several repositories. */
    async listIssuesAcross(repoPaths) {
      return gathered(repoPaths, async (repoPath) => {
        const connection = await connect(repoPath)
        if (!connection.ready || !connection.repo) return []
        const found = JSON.parse((await glab(mergeRequestListArgs(connection.repo, 'issue', { state: 'opened', args: ['--assignee', '@me'], search: '', unsupported: [] }))).stdout) as GitLabIssue[]
        return (found ?? []).map(toIssue)
      })
    },
  }
}
