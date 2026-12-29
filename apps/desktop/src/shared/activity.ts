/**
 * What a call made of the main process is called in the activity log, and
 * the line of detail under it. Pure, so that it can be checked on its own.
 */
import { METHOD_LABELS, MUTATING_METHODS } from './api'
import { formatSanitizedExternalUrl } from './externalLinks'

export type ActivityScope = 'application' | 'repository' | 'bot'

/**
 * One line of the activity log. Repository operations are logged under a repo
 * path, bot tool mutations under the `bot` scope with `botId`, and the
 * application's own under `application`.
 */
export interface ActivityEntry {
  id: number
  scope: ActivityScope
  repoPath: string | null
  /** Bot identifier when `scope === 'bot'`. */
  botId?: string | null
  /** Opaque exchange identifier when this entry summarizes a persisted bot AI request/response exchange. */
  aiExchangeId?: string | null
  /** Epoch milliseconds. */
  at: number
  label: string
  detail: string
  durationMs: number
  ok: boolean
  /** What went wrong, when something did. */
  error: string
}

const words = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()

/** Up to three names, then how many more there are. */
function list(names: readonly unknown[]): string {
  const shown = names.slice(0, 3).map(String)
  return shown.length === names.length ? shown.join(', ') : `${shown.join(', ')} +${names.length - shown.length} more`
}

/** The subject of a commit message: its first line, cut short. */
const subject = (message: unknown): string => (typeof message === 'string' ? message.split('\n')[0].slice(0, 80) : '')

const firstLine = (text: string): string => text.trim().split('\n')[0]

/** The part of a path that tells the repository apart in a line of its own: its name. */
const nameOf = (file: unknown): string => (typeof file === 'string' ? file.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) ?? file : '')

/** The first string argument that is a ref, a name or a path, as the detail of a call that has one. */
function named(args: readonly unknown[], at: number): string {
  const value = args[at]
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['ref', 'name', 'branch', 'remote', 'path', 'onto', 'kind', 'label']) {
      if (typeof record[key] === 'string') return record[key] as string
    }
    for (const key of ['message', 'url', 'body']) {
      if (typeof record[key] === 'string') return firstLine(record[key] as string)
    }
  }
  return Array.isArray(value) ? list(value) : ''
}

const NON_REPO_GIT_METHODS: ReadonlySet<string> = new Set(['git.sshKeys', 'git.generateSshKey', 'git.lfsInstalled'])

const SERVICE_NAMES: Readonly<Record<string, string>> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  azure: 'Azure DevOps',
  bitbucket: 'Bitbucket',
  jira: 'Jira',
  trello: 'Trello',
  ai: 'AI',
  chat: 'Agent chat',
  bots: 'Bots',
  mcp: 'MCP',
  prompts: 'Prompts',
  secrets: 'Secrets',
  terminal: 'Terminal',
  repo: 'Repository',
  app: 'App',
  liveServer: 'Live Server',
  events: 'Events',
  cliAgents: 'CLI Agents',
  database: 'Database',
  queues: 'Queues',
  jobs: 'Background jobs',
  workflows: 'Workflows',
}

const PATH_FIRST_ARG_METHODS: ReadonlySet<string> = new Set([
  'repo.inspect',
  'app.readTextFile',
  'app.writeTextFile',
  'app.deleteFile',
  'app.readImage',
  'app.showItemInFolder',
  'app.openPath',
])

const NO_DETAIL_METHODS: ReadonlySet<string> = new Set(['terminal.write', 'terminal.stageSessionFiles'])

/**
 * How a call is shown in the log, or null when it is not logged at all.
 *
 * Every operation on a repository is logged, and so is every other git call
 * while `extended` is on. Of the application's own calls, the ones that change
 * something are logged, and so is each request made of GitHub or of an AI.
 */
export function describeCall(method: string, args: readonly unknown[], extended: boolean): { scope: ActivityScope; label: string; detail: string } | null {
  const dot = method.indexOf('.')
  const domain = method.slice(0, dot)
  const name = method.slice(dot + 1)
  if (domain === 'git') {
    if (!MUTATING_METHODS.has(method) && !extended) return null
    const detail = (() => {
      switch (name) {
        case 'commitChanges':
          return [subject((args[1] as { message?: string } | undefined)?.message), (args[1] as { amend?: boolean } | undefined)?.amend ? '(amending)' : ''].filter(Boolean).join(' ')
        case 'stage':
        case 'unstage':
        case 'discard':
          return list((args[1] as readonly string[]) ?? [])
        case 'discardAll':
          return (args[1] as { includeStaged?: boolean } | undefined)?.includeStaged ? 'all changes' : 'unstaged changes'
        case 'ignore':
          return `${list((args[1] as readonly string[]) ?? [])} (${String(args[2] ?? 'file')})`
        case 'fetch': {
          const opts = args[1] as { remote?: string; automatic?: boolean } | undefined
          const remote = typeof opts?.remote === 'string' ? opts.remote : ''
          if (opts?.automatic) return remote ? `${remote} (automatic)` : 'automatic'
          return remote
        }
        default:
          return named(args, 1)
      }
    })()
    const hasRepo = !NON_REPO_GIT_METHODS.has(method) && typeof args[0] === 'string' && args[0] !== ''
    return { scope: hasRepo ? 'repository' : 'application', label: METHOD_LABELS[method] ?? words(name), detail }
  }
  // What is asked of GitHub, of GitLab, of Azure DevOps, of Bitbucket, of Jira, of Trello and of an AI is asked over the network, and is worth a line; reading
  // whether any is available is not, as the interface does so whenever a branch changes.
  if (
    (domain === 'github' && name !== 'connection' && name !== 'listIssueFilters') ||
    (domain === 'gitlab' && name !== 'connection') ||
    (domain === 'azure' && name !== 'connection') ||
    (domain === 'bitbucket' && name !== 'connection') ||
    (domain === 'jira' && name !== 'connection' && name !== 'account') ||
    (domain === 'trello' && name !== 'connection') ||
    (domain === 'ai' && name !== 'status' && name !== 'updateSettings')
  ) {
    const service = SERVICE_NAMES[domain] ?? 'GitHub'
    return { scope: 'application', label: `${service}: ${words(name)}`, detail: named(args, 1) }
  }
  switch (method) {
    case 'app.addRecentRepo':
      return { scope: 'application', label: 'Opened repository', detail: nameOf(args[0]) }
    case 'app.removeRecentRepo':
      return { scope: 'application', label: 'Removed a recent repository', detail: nameOf(args[0]) }
    case 'app.updateSettings':
      return { scope: 'application', label: 'Settings changed', detail: Object.keys((args[0] as object | undefined) ?? {}).join(', ') }
    case 'app.saveWorkspace':
      return { scope: 'application', label: 'Workspace saved', detail: named(args, 0) }
    case 'app.deleteWorkspace':
      return { scope: 'application', label: 'Workspace removed', detail: '' }
    case 'app.setFavorite':
      return {
        scope: 'application',
        label: args[1] ? 'Favorite added' : 'Favorite removed',
        detail: nameOf((args[0] as { path?: string } | undefined)?.path ?? args[0]),
      }
    case 'app.createProfile':
      return { scope: 'application', label: 'Profile created', detail: named(args, 0) }
    case 'app.updateProfile':
      return { scope: 'application', label: 'Profile changed', detail: named(args, 1) }
    case 'app.deleteProfile':
      return { scope: 'application', label: 'Profile removed', detail: named(args, 0) }
    case 'app.openProfileWindow':
      return { scope: 'application', label: 'Opened profile in a new window', detail: named(args, 0) }
    case 'app.switchProfile':
      return { scope: 'application', label: 'Switched profile', detail: `${named(args, 0)} (opengit restarts)` }
    case 'app.setAutoUpdate':
      return { scope: 'application', label: 'Automatic updates', detail: args[0] ? 'Enabled' : 'Disabled' }
    case 'app.setReceiveReleaseCandidates':
      return { scope: 'application', label: 'Release candidate updates', detail: args[0] ? 'Enabled' : 'Disabled' }
    case 'app.checkForUpdates':
      return { scope: 'application', label: 'Checked for updates', detail: '' }
    case 'app.downloadUpdate':
      return { scope: 'application', label: 'Downloaded update', detail: '' }
    case 'app.installUpdate':
      return { scope: 'application', label: 'Install update', detail: '' }
    case 'app.recheckGit':
      return { scope: 'application', label: 'Checked Git installation', detail: '' }
    case 'repo.init':
      return { scope: 'application', label: 'Created repository', detail: nameOf(args[0]) }
    case 'repo.clone':
      return { scope: 'application', label: 'Cloned repository', detail: `${String(args[0] ?? '')} into ${nameOf(args[1])}` }
    case 'liveServer.start': {
      const repo = nameOf(args[0])
      const root = typeof args[1] === 'string' && args[1].trim() ? args[1].trim() : ''
      return { scope: 'repository', label: 'Live Server: Start', detail: root ? `${repo} (${root})` : repo }
    }
    case 'liveServer.stop': {
      const repo = nameOf(args[0])
      const root = typeof args[1] === 'string' && args[1].trim() ? args[1].trim() : ''
      return { scope: 'repository', label: 'Live Server: Stop', detail: root ? `${repo} (${root})` : repo }
    }
    case 'prompts.save':
      return { scope: 'application', label: 'Prompt saved', detail: named(args, 0) }
    case 'prompts.delete':
      return { scope: 'application', label: 'Prompt deleted', detail: '' }
    case 'secrets.set':
      return {
        scope: 'application',
        label: 'Secret created',
        detail: typeof (args[0] as { name?: unknown } | undefined)?.name === 'string' ? (args[0] as { name: string }).name : '',
      }
    case 'secrets.replaceValue':
      return {
        scope: 'application',
        label: 'Secret value replaced',
        detail: typeof (args[0] as { name?: unknown } | undefined)?.name === 'string' ? (args[0] as { name: string }).name : '',
      }
    case 'secrets.updateDescription':
      return {
        scope: 'application',
        label: 'Secret description updated',
        detail: typeof (args[0] as { name?: unknown } | undefined)?.name === 'string' ? (args[0] as { name: string }).name : '',
      }
    case 'secrets.delete':
      return { scope: 'application', label: 'Secret deleted', detail: typeof args[0] === 'string' ? args[0] : '' }
    case 'mcp.saveServer':
      return {
        scope: 'application',
        label: 'MCP server saved',
        detail: typeof (args[0] as { name?: unknown } | undefined)?.name === 'string' ? (args[0] as { name: string }).name : '',
      }
    case 'mcp.deleteServer':
      return { scope: 'application', label: 'MCP server deleted', detail: typeof args[0] === 'string' ? args[0] : '' }
    case 'mcp.setDefaultForNewBots':
      return {
        scope: 'application',
        label: 'MCP default updated',
        detail: `${typeof args[0] === 'string' ? args[0] : ''} (${args[1] ? 'default on' : 'default off'})`.trim(),
      }
    case 'mcp.signIn':
      return { scope: 'application', label: 'MCP sign-in', detail: typeof args[0] === 'string' ? args[0] : '' }
    case 'mcp.signOut':
      return { scope: 'application', label: 'MCP sign-out', detail: typeof args[0] === 'string' ? args[0] : '' }
    case 'jobs.cancel':
      return { scope: 'application', label: 'Cancelled background job', detail: typeof args[0] === 'string' ? args[0] : '' }
    case 'jobs.retry':
      return { scope: 'application', label: 'Retried background job', detail: typeof args[0] === 'string' ? args[0] : '' }
    case 'workflows.create':
      return { scope: 'application', label: 'Created workflow', detail: named(args, 0) }
    case 'workflows.update':
      return { scope: 'application', label: 'Updated workflow', detail: named(args, 1) || (typeof args[0] === 'string' ? args[0] : '') }
    case 'workflows.delete':
      return { scope: 'application', label: 'Deleted workflow', detail: typeof args[0] === 'string' ? args[0] : '' }
    case 'workflows.createAction':
      return { scope: 'application', label: 'Created workflow action', detail: named(args, 0) }
    case 'workflows.deleteAction':
      return { scope: 'application', label: 'Deleted workflow action', detail: typeof args[0] === 'string' ? args[0] : '' }
    case 'workflows.run':
      return { scope: 'application', label: 'Started workflow', detail: typeof args[0] === 'string' ? args[0] : '' }
    case 'workflows.invokeAction':
      return { scope: 'application', label: 'Invoked workflow action', detail: typeof args[0] === 'string' ? args[0] : '' }
    case 'workflows.cancelRun':
      return { scope: 'application', label: 'Cancelled workflow run', detail: typeof args[0] === 'string' ? args[0] : '' }
    default:
      return null
  }
}

/**
 * Describe any IPC call when it fails so every error reaches the activity log,
 * even when normal (successful) calls of that method are not logged.
 */
export function describeCallError(method: string, args: readonly unknown[]): { scope: ActivityScope; label: string; detail: string } {
  const known = describeCall(method, args, true)
  if (known) return known
  const dot = method.indexOf('.')
  if (dot < 0) return { scope: 'application', label: 'API error', detail: method }
  const domain = method.slice(0, dot)
  const name = method.slice(dot + 1)
  const hasFirstRepo = typeof args[0] === 'string' && args[0] !== ''

  if ((method === 'repo.watch' || method === 'repo.unwatch') && hasFirstRepo) {
    return {
      scope: 'repository',
      label: name === 'watch' ? 'Watch repository' : 'Unwatch repository',
      detail: nameOf(args[0]),
    }
  }
  const service = SERVICE_NAMES[domain] ?? words(domain)
  if ((domain === 'chat' || method === 'terminal.open') && hasFirstRepo) {
    return {
      scope: 'repository',
      label: `${service}: ${words(name)}`,
      detail: named(args, 1) || nameOf(args[0]),
    }
  }
  if (NO_DETAIL_METHODS.has(method)) {
    return { scope: 'application', label: `${service}: ${words(name)}`, detail: '' }
  }
  if (method === 'app.openExternal') {
    return { scope: 'application', label: `${service}: ${words(name)}`, detail: formatSanitizedExternalUrl(args[0]) }
  }
  const detail = PATH_FIRST_ARG_METHODS.has(method) ? nameOf(args[0]) : named(args, 0)
  return { scope: 'application', label: `${service}: ${words(name)}`, detail }
}

export interface ActivityRepoOption {
  repoPath: string
  label: string
  open: boolean
}

const repoCompareKey = (file: string): string => {
  const normalized = file.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  return /^[A-Za-z]:/.test(normalized) ? normalized.toLowerCase() : normalized
}

const parentOf = (file: string): string => {
  const parts = file.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean)
  return parts.length >= 2 ? parts[parts.length - 2] : ''
}

/**
 * Build the list of repositories selectable in the activity log: every open
 * repository tab first, followed by any closed repository that still has entries.
 */
export function activityRepoOptions(
  openTabs: readonly { repoPath: string; name: string; worktree?: string }[],
  loggedRepoPaths: readonly string[],
): ActivityRepoOption[] {
  const options: ActivityRepoOption[] = []
  const seen = new Set<string>()

  for (const tab of openTabs) {
    const key = repoCompareKey(tab.repoPath)
    if (seen.has(key)) continue
    seen.add(key)
    options.push({
      repoPath: tab.repoPath,
      label: tab.worktree ? `${tab.name} (${tab.worktree})` : tab.name,
      open: true,
    })
  }

  for (const repoPath of loggedRepoPaths) {
    if (!repoPath) continue
    const key = repoCompareKey(repoPath)
    if (seen.has(key)) continue
    seen.add(key)
    options.push({
      repoPath,
      label: nameOf(repoPath) || repoPath,
      open: false,
    })
  }

  const counts = new Map<string, number>()
  for (const option of options) counts.set(option.label, (counts.get(option.label) ?? 0) + 1)

  return options.map((option) => {
    if ((counts.get(option.label) ?? 0) <= 1) return option
    const parent = parentOf(option.repoPath)
    return parent ? { ...option, label: `${option.label} (${parent})` } : option
  })
}

/** The log as plain text, a line an entry, the oldest first. */
export function activityText(entries: readonly ActivityEntry[]): string {
  return entries
    .map((entry) => {
      const time = new Date(entry.at).toLocaleTimeString('en-GB', { hour12: false })
      const errorText = entry.error.replace(/\r?\n+/g, ' | ').trim()
      return `${time}  ${entry.label}${entry.detail ? `  ${entry.detail}` : ''}  (${Math.round(entry.durationMs)} ms)${entry.ok ? '' : `  FAILED: ${errorText}`}`
    })
    .join('\n')
}
