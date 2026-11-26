/**
 * Types shared by the main process, the preload script and the renderer.
 * This module must stay free of Node and DOM APIs.
 */
import type { GitProgress } from '@opengit/core'
import type { AgentStatus } from './agentStatus'
import type { ActivityEntry } from './activity'
import type { RepoLink } from './links'
import type { PiAgentEvent } from './piAgent'

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type ThemeId = 'dark' | 'light'

export type UiScale = 'sm' | 'md' | 'lg'

/**
 * How a diff is shown: only the changes with the lines around them (`hunk`),
 * or the whole file with the changes in place (`inline`) or side by side (`split`).
 */
export type DiffLayout = 'hunk' | 'inline' | 'split'

export interface GraphSettings {
  showRemoteBranches: boolean
  showTags: boolean
  showStashes: boolean
  showHeadRefs: boolean
  showDate: boolean
  /** Show author dates instead of committer dates. */
  useAuthorDate: boolean
  /** Show "2 hours ago" instead of an absolute date. */
  relativeDates: boolean
  /** Commits loaded per page of the graph. */
  pageSize: number
}

export type AiProvider = 'none' | 'openai' | 'anthropic'

/** Agent sessions, as the Agents view starts and shows them. */
export interface AgentSettings {
  /** The graph shows a WIP row for each worktree with uncommitted changes or an agent at work there. */
  showWorktreeWip: boolean
  /** Commands run one after another in a new session's worktree before its agent starts, one per line; by repository path. */
  setupCommands: Record<string, string>
  /** The agent the Start button starts, by id; empty for the first one installed. */
  defaultAgent: string
}

export interface AiSettings {
  provider: AiProvider
  /** OpenAI-compatible base URL, e.g. `https://api.openai.com/v1` or a local Ollama at `http://localhost:11434/v1`. */
  baseUrl: string
  model: string
  apiKey: string
  maxTokens: number
}

export interface AppSettings {
  theme: ThemeId
  uiScale: UiScale
  diffLayout: DiffLayout
  wordDiff: boolean
  ignoreWhitespace: boolean
  /** Wrap long lines of a diff instead of scrolling sideways. */
  diffWordWrap: boolean
  contextLines: number
  defaultPull: 'merge' | 'rebase'
  autoFetch: boolean
  autoFetchInterval: number
  pruneOnFetch: boolean
  graph: GraphSettings
  /** Id of the terminal app to open, empty for the system default. */
  terminal: string
  /** Open terminals in opengit's own panel; otherwise in that app. */
  terminalInApp: boolean
  /** Id of the editor to open files in, empty for the system default. */
  editor: string
  /** The tool git's `difftool` and `mergetool` start, by git's name for it; empty for the one git's config names. */
  diffTool: string
  /** Path to the git executable; empty to find `git` on PATH. */
  gitPath: string
  confirmDiscardAll: boolean
  confirmForcePush: boolean
  /** How the commit panel lists changed files: by full path, or as a tree of folders. */
  changesView: 'path' | 'tree'
  /** Push the branch after each commit made from the commit panel. */
  pushAfterCommit: boolean
  startInLaunchpad: boolean
  reopenLastTabs: boolean
  /** Log every git call the app makes in the activity log, not only its operations. */
  extendedActivityLog: boolean
  ai: AiSettings
  agents: AgentSettings
}

// ---------------------------------------------------------------------------
// Repos, workspaces, tooling
// ---------------------------------------------------------------------------

export interface RepoInfo {
  /** Canonical working tree root, or the git directory for bare repositories. */
  path: string
  name: string
  gitDir: string
  commonDir: string
  isBare: boolean
  isLinkedWorktree: boolean
  /** Root of the main worktree when this is a linked worktree. */
  mainWorktreePath?: string
  isShallow: boolean
  usesLfs: boolean
}

export interface RecentRepo {
  path: string
  name: string
  lastOpened: number
}

export interface Workspace {
  id: string
  name: string
  repoPaths: string[]
}

export interface TerminalInfo {
  id: string
  name: string
  available: boolean
}

export interface EditorInfo {
  id: string
  name: string
  available: boolean
}

/** A checkout as the Agents view shows it: a worktree, with what is going on in it. */
export interface CheckoutSummary {
  path: string
  /** The folder's name. */
  name: string
  /** The branch checked out there, when it is on one. */
  branch?: string
  /** HEAD is detached at this commit, or the branch has no commits yet and points here. */
  sha: string
  isMain: boolean
  locked: boolean
  /** Git remembers the checkout, but its folder is gone. */
  missing: boolean
  /** Files changed there, staged or not, and untracked ones. */
  changed: number
  ahead: number
  behind: number
}

/** A coding agent that can be started on a task in the terminal. */
export interface AgentInfo {
  id: string
  name: string
  /** Its command is installed. */
  available: boolean
}

/** A coding agent's plugin: the hook in its own settings that makes it tell opengit what it is doing. */
export interface AgentPluginInfo {
  id: string
  name: string
  /** opengit has a plugin for it. */
  supported: boolean
  /** The agent's command is installed. */
  agentInstalled: boolean
  /** opengit's hook is in its settings. */
  installed: boolean
  /** The settings file the hook goes in. */
  file: string
  /** Why there is no plugin, or why its settings could not be read. */
  note: string
}

export type Platform = 'darwin' | 'win32' | 'linux'

/** Component shown by the development gallery instead of the app. */
export type Gallery = 'graph' | 'diff' | 'merge'

export interface AppInfo {
  version: string
  electron: string
  node: string
  chrome: string
  git: string
  gitPath: string
  platform: Platform
  /** The user's home folder, for default locations. */
  homeDir: string
  /** Set when the app was launched into the development gallery. */
  gallery?: Gallery
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

export type PullRequestState = 'open' | 'closed' | 'merged'

export interface PullRequestRef {
  label: string
  ref: string
  sha: string
  repo: string
}

export interface PullRequest {
  number: number
  title: string
  body: string
  state: PullRequestState
  draft: boolean
  author: string
  authorAvatarUrl: string
  head: PullRequestRef
  base: PullRequestRef
  url: string
  createdAt: number
  updatedAt: number
  isAuthor: boolean
  /** The signed-in user was asked to review. */
  isReviewer: boolean
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | ''
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  checks: 'SUCCESS' | 'FAILURE' | 'PENDING' | 'NONE'
  additions: number
  deletions: number
  changedFiles: number
}

/** A run of a GitHub Actions workflow, as `gh run list` reports it. */
export interface WorkflowRun {
  id: number
  /** The workflow's name. */
  name: string
  /** The first line of the commit's message. */
  title: string
  /** A run that is waiting to start counts as queued. */
  status: 'queued' | 'in_progress' | 'completed'
  /** Only a finished run has an outcome. */
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped' | 'neutral' | 'timed_out' | 'other' | null
  /** What started the run, e.g. `push` or `pull_request`. */
  event: string
  branch: string
  /** The commit the run is of. */
  sha: string
  createdAt: number
  updatedAt: number
  url: string
}

export interface Issue {
  number: number
  /** The service's own name for it, where it has one besides a number: Jira's `TEAM-123`, a Trello card's short link. */
  key?: string
  /** What the service calls it where that is not its name, for what is asked of the service: a Trello card's id. */
  id?: string
  title: string
  state: 'open' | 'closed'
  /** Why GitHub says a closed issue was closed; null while it is open, or when it does not say. */
  stateReason: 'completed' | 'not planned' | null
  author: string
  authorAvatarUrl: string
  url: string
  createdAt: number
  updatedAt: number
  labels: string[]
  assignees: string[]
}

/** A comment made on an issue. */
export interface IssueComment {
  author: string
  createdAt: number
  body: string
  url: string
}

/** An issue with its text: what it says, and what was said about it. */
export interface IssueDetails extends Issue {
  body: string
  comments: IssueComment[]
  /** The signed-in user opened it. */
  isAuthor: boolean
  /** The signed-in user is among those it is assigned to. */
  isAssignee: boolean
  /** Why the comments could not be read, when the rest of it could; unset when they were. */
  commentsUnavailable?: string
  /** The other states it may be moved to, where the service tells of them for its type; unset where it does not. */
  states?: string[]
}

/** One GitHub host that may be used, and the account in use there: null where `gh` is signed out, or unsure. */
export interface GitHubHost {
  host: string
  login: string | null
}

export interface GitHubConnection {
  /** Signed in to the repository's host: in Preferences, or else through the `gh` CLI. */
  ready: boolean
  /** Reason it is not ready, phrased for the user. */
  reason: string
  /** `owner/repo` when the repository is hosted on GitHub, otherwise null. */
  slug: string | null
  login: string
}

/**
 * A GitHub account opengit holds a token for, signed in from Preferences. One
 * per host. The token itself never leaves the main process.
 */
export interface GitHubAccount {
  host: string
  login: string
  /** How the token was got: approved in the browser (the device flow), or pasted. */
  method: 'oauth' | 'token'
  /** The token is encrypted with the OS keychain; else it is kept in plain text, as no keychain could be used. */
  encrypted: boolean
  /** The OAuth scopes GitHub reports for the token; empty for a fine-grained token, which reports none. */
  scopes: string[]
}

/** The accounts opengit is signed in to, and whether signing in through the browser can be offered. */
export interface GitHubAccounts {
  accounts: GitHubAccount[]
  /** An OAuth App's client ID is set, so the device flow can be used for github.com. */
  deviceFlow: boolean
}

/** A sign-in through the browser under way: the code the user enters at the address. */
export interface GitHubDeviceSignIn {
  userCode: string
  verificationUri: string
  /** Epoch milliseconds when the code stops working. */
  expiresAt: number
}

/** A repository the signed-in user can reach on a GitHub host, to clone. */
export interface GitHubRepository {
  /** `owner/name`. */
  fullName: string
  owner: string
  name: string
  description: string
  private: boolean
  fork: boolean
  archived: boolean
  /** Epoch milliseconds of the last push; 0 when never pushed to. */
  pushedAt: number
  httpsUrl: string
  sshUrl: string
}

/** Whether a repository is hosted on a service, and whether its command-line tool can be used for it. The same for GitLab, where `slug` is the repository's full address. */
export type ForgeConnection = GitHubConnection

export interface CreatePullRequestInput {
  base: string
  head: string
  title: string
  body: string
  draft: boolean
  /** Logins asked to review; GitHub only. */
  reviewers?: string[]
  /** Logins it is assigned to; GitHub only. */
  assignees?: string[]
  /** Labels put on it; GitHub only. */
  labels?: string[]
}

/** How a pull request is merged on GitHub. */
export type MergeMethod = 'merge' | 'squash' | 'rebase'

/** What a review said of a pull request. */
export interface PullRequestReview {
  author: string
  authorAvatarUrl: string
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'
  body: string
  /** Epoch milliseconds; 0 for a review not yet submitted. */
  submittedAt: number
  url: string
}

/** One check of a pull request's last commit: a run of GitHub Actions or another service's status. */
export interface PullRequestCheck {
  name: string
  status: 'success' | 'failure' | 'pending' | 'neutral' | 'skipped'
  url: string
}

/** A pull request read on its own: its conversation, its reviews and checks, and how it may be merged. */
export interface PullRequestDetails extends PullRequest {
  comments: (IssueComment & { authorAvatarUrl: string })[]
  reviews: PullRequestReview[]
  checkRuns: PullRequestCheck[]
  /** Who is asked to review and has not yet: logins, or team names. */
  requestedReviewers: string[]
  assignees: string[]
  labels: string[]
  /** The merge methods the repository allows, in GitHub's order. */
  mergeMethods: MergeMethod[]
}

/** An account a repository can be made under on GitHub: the signed-in user, or an organisation they belong to. */
export interface GitHubOwner {
  login: string
  kind: 'user' | 'organization'
}

// ---------------------------------------------------------------------------
// AI
// ---------------------------------------------------------------------------

export interface AiStatus {
  configured: boolean
  provider: AiProvider
  model: string
}

/** What the application menu asks the interface to do. */
export type MenuAction =
  | 'new-tab'
  | 'open-repo'
  | 'clone-repo'
  | 'init-repo'
  | 'close-tab'
  | 'preferences'
  | 'activity'
  | 'launchpad'
  | 'toggle-theme'
  | 'shortcuts'
  | 'about'
  | 'undo'
  | 'redo'
  | 'fuzzy'
  | 'terminal'
  | 'agent-session'
  | 'new-file'

// ---------------------------------------------------------------------------
// Events pushed from the main process to the renderer
// ---------------------------------------------------------------------------

export type RepoChangeReason = 'refs' | 'head' | 'index' | 'worktree' | 'operation'

export interface AppEvents {
  'repo:changed': { repoPath: string; reason: RepoChangeReason }
  'git:progress': { repoPath: string; progress: GitProgress }
  'op:busy': { repoPath: string; busy: boolean; label: string }
  /** A line was added to the activity log. */
  'activity:entry': { entry: ActivityEntry }
  /** The system asked the app to open a link. */
  'app:link': { link: RepoLink }
  'settings:changed': AppSettings
  'menu:action': { action: MenuAction }
  /** Output of a terminal of the built-in panel; batches of what its shell printed. */
  'terminal:data': { id: string; data: string }
  /** A terminal's shell has ended. */
  'terminal:exit': { id: string; exitCode: number }
  /** An agent in a terminal told what it is doing. */
  /** `agent` names the agent where the note tells which it is: one started in a plain terminal is known by it. */
  'agent:status': { id: string; status: AgentStatus; agent?: string }
  /** The built-in agent of the checkout at `cwd` did something. */
  'pi:event': { cwd: string; event: PiAgentEvent }
  /** Which GitHub hosts count was asked of `gh`, and answered. */
  'github:hosts': { hosts: GitHubHost[] }
}
