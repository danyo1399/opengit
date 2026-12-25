/** Pure ref name validation and linked remote branch helpers shared across main and renderer. */
import type { Branch, Remote } from '@opengit/core'

export interface LinkedRemoteBranch {
  /** Full remote-tracking branch name, e.g. `origin/feature/foo`. */
  name: string
  /** Remote name, e.g. `origin`. */
  remote: string
  /** Branch name on the remote, e.g. `feature/foo`. */
  branch: string
  /** True when this is the local branch's configured upstream tracking branch. */
  isUpstream: boolean
}

/**
 * Find remote-tracking branches linked to `branchName`: its configured remote upstream
 * (unless it belongs to another local branch, e.g. `origin/main` tracked by a feature branch)
 * followed by any same-named remote branches across configured remotes.
 */
export function linkedRemoteBranches(
  branches: readonly Branch[],
  branchName: string,
  remotes?: readonly Remote[],
): LinkedRemoteBranch[] {
  const local = branches.find((item) => item.isLocal && item.name === branchName)
  const remoteBranches = branches.filter((item) => item.isRemote && item.remote && item.shortName)
  const defaultRemoteName = remotes?.find((remote) => remote.isDefault)?.name ?? 'origin'
  const result: LinkedRemoteBranch[] = []
  const seen = new Set<string>()

  if (local?.upstreamRemote && local.upstreamBranch && !local.gone) {
    const upstream = remoteBranches.find(
      (item) => item.remote === local.upstreamRemote && item.shortName === local.upstreamBranch,
    )
    if (upstream) {
      const sharedOtherBranch =
        upstream.shortName !== branchName &&
        branches.some(
          (other) =>
            other.isLocal &&
            other.name !== branchName &&
            (other.name === upstream.shortName || other.upstream === upstream.name),
        )
      if (!sharedOtherBranch) {
        result.push({ name: upstream.name, remote: upstream.remote!, branch: upstream.shortName, isUpstream: true })
        seen.add(upstream.name)
      }
    }
  }

  const sameName = remoteBranches
    .filter((item) => item.shortName === branchName && !seen.has(item.name))
    .sort((a, b) => {
      const aDefault = a.remote === defaultRemoteName
      const bDefault = b.remote === defaultRemoteName
      if (aDefault !== bDefault) return aDefault ? -1 : 1
      return a.name.localeCompare(b.name)
    })

  for (const item of sameName) {
    result.push({ name: item.name, remote: item.remote!, branch: item.shortName, isUpstream: false })
  }

  return result
}

const FORBIDDEN = /[\x00-\x20\x7f~^:?*[\\]/

/** Why `name` is not a valid branch or tag name, or undefined when it looks valid. */
export function refNameError(name: string): string | undefined {
  if (!name.trim()) return 'Enter a name.'
  if (name.startsWith('-')) return 'A name cannot start with a dash.'
  if (name.endsWith('.') || name.endsWith('.lock')) return 'A name cannot end with "." or ".lock".'
  if (name.endsWith('/')) return 'A name cannot end with "/".'
  if (name.includes('//')) return 'A name cannot contain "//".'
  if (name.includes('..') || /(^|\/)\.(\/|$)/.test(name)) return 'A name cannot contain ".." or "/." segments.'
  if (name.includes('@{')) return 'A name cannot contain "@{".'
  const forbidden = FORBIDDEN.exec(name)
  if (forbidden) return `A name cannot contain "${forbidden[0] === ' ' ? 'space' : forbidden[0]}".`
  return undefined
}

/** Whether `name` collides with one of the existing ref short names. */
export function refNameTaken(name: string, existing: readonly string[]): string | undefined {
  return existing.some((item) => item.toLowerCase() === name.toLowerCase()) ? `"${name}" already exists.` : undefined
}

/** A ref name as it is typed: each space becomes a dash, which a name can hold. */
export function spacesToDashes(name: string): string {
  return name.replaceAll(' ', '-')
}

/** Hover tooltip text for a remote row: both URLs when fetch and push differ, otherwise the single URL. */
export function remoteUrlTooltip(remote: Pick<Remote, 'fetchUrl' | 'pushUrl'>): string | undefined {
  const fetchUrl = remote.fetchUrl?.trim() ?? ''
  const pushUrl = remote.pushUrl?.trim() ?? ''
  if (fetchUrl && pushUrl && pushUrl !== fetchUrl) {
    return `Fetch: ${fetchUrl}\nPush: ${pushUrl}`
  }
  return fetchUrl || pushUrl || undefined
}
