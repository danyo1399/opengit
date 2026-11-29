/**
 * What a call made of the main process is called in the activity log, and
 * the line of detail under it. Pure, so that it can be checked on its own.
 */
import { METHOD_LABELS, MUTATING_METHODS } from './api'

export type ActivityScope = 'application' | 'repository'

/**
 * One line of the activity log. The repository's operations are logged under
 * its path; the application's own, such as opening a repository, under none.
 */
export interface ActivityEntry {
  id: number
  scope: ActivityScope
  repoPath: string | null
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
    for (const key of ['ref', 'name', 'branch', 'remote', 'path', 'onto', 'kind']) {
      if (typeof record[key] === 'string') return record[key] as string
    }
    for (const key of ['message', 'url']) {
      if (typeof record[key] === 'string') return firstLine(record[key] as string)
    }
  }
  return Array.isArray(value) ? list(value) : ''
}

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
        case 'ignore':
          return `${list((args[1] as readonly string[]) ?? [])} (${String(args[2] ?? 'file')})`
        default:
          return named(args, 1)
      }
    })()
    return { scope: 'repository', label: METHOD_LABELS[method] ?? words(name), detail }
  }
  // What is asked of GitHub, of GitLab, of Azure DevOps, of Bitbucket and of an AI is asked over the network, and is worth a line; reading
  // whether any is available is not, as the interface does so whenever a branch changes.
  if (
    (domain === 'github' && name !== 'connection') ||
    (domain === 'gitlab' && name !== 'connection') ||
    (domain === 'azure' && name !== 'connection') ||
    (domain === 'bitbucket' && name !== 'connection') ||
    (domain === 'trello' && name !== 'connection') ||
    (domain === 'ai' && name !== 'status' && name !== 'updateSettings')
  ) {
    const service = domain === 'ai' ? 'AI' : domain === 'gitlab' ? 'GitLab' : domain === 'azure' ? 'Azure DevOps' : domain === 'bitbucket' ? 'Bitbucket' : domain === 'trello' ? 'Trello' : 'GitHub'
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
    case 'repo.init':
      return { scope: 'application', label: 'Created repository', detail: nameOf(args[0]) }
    case 'repo.clone':
      return { scope: 'application', label: 'Cloned repository', detail: `${String(args[0] ?? '')} into ${nameOf(args[1])}` }
    default:
      return null
  }
}

/** The log as plain text, a line an entry, the oldest first. */
export function activityText(entries: readonly ActivityEntry[]): string {
  return entries
    .map((entry) => {
      const time = new Date(entry.at).toLocaleTimeString('en-GB', { hour12: false })
      return `${time}  ${entry.label}${entry.detail ? `  ${entry.detail}` : ''}  (${Math.round(entry.durationMs)} ms)${entry.ok ? '' : `  FAILED: ${entry.error}`}`
    })
    .join('\n')
}
