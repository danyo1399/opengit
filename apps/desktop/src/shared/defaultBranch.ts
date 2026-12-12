import type { Branch, GitflowConfig, Ref, Remote } from '@opengit/core'

/** What is known of the branches, refs, and remotes of a repository, enough to name its default branch. */
export interface DefaultBranchSource {
  branches: readonly Branch[]
  refs: readonly Ref[]
  remotes?: readonly Remote[]
  /** Gitflow's configuration, while it is initialised in the repository. */
  gitflow: GitflowConfig | null
}

/** Options that constrain how `defaultBranchName` picks a candidate. */
export interface DefaultBranchOptions {
  /** Only return local branches (never remote-tracking names such as `origin/develop`). */
  localOnly?: boolean
  /** Exclude a branch name (e.g. the branch being compared or used as PR head). */
  exclude?: string
}

/**
 * Resolve the remote-tracking branch that a remote `HEAD` ref points at.
 * Uses `ref.symref` when available, falling back to SHA matching with a
 * preference for `main`/`master` when multiple remote branches share a commit.
 */
export function remoteHeadBranch(ref: Ref, branches: readonly Branch[]): Branch | undefined {
  if (ref.type !== 'remote' || ref.remoteBranch !== 'HEAD' || !ref.remote) return undefined
  const prefix = `refs/remotes/${ref.remote}/`
  if (ref.symref?.startsWith(prefix)) {
    const shortName = ref.symref.slice(prefix.length)
    const exact = branches.find((branch) => branch.isRemote && branch.remote === ref.remote && branch.shortName === shortName)
    if (exact) return exact
  }
  const sameSha = branches.filter((branch) => branch.isRemote && branch.remote === ref.remote && branch.sha === ref.sha)
  if (sameSha.length <= 1) return sameSha[0]
  return sameSha.find((branch) => branch.shortName === 'main') ?? sameSha.find((branch) => branch.shortName === 'master') ?? sameSha[0]
}

/**
 * The branch work in the repository starts from: the develop branch of an
 * initialised Gitflow, else the remote's default branch, else Gitflow's main,
 * `main`, or `master`, else the branch checked out. A local branch is preferred
 * over a remote-tracking one of the same name; the remote-tracking name comes
 * back when there is no local branch for it (unless `localOnly` is set).
 */
export function defaultBranchName(
  { branches = [], refs = [], remotes = [], gitflow = null }: DefaultBranchSource,
  options: DefaultBranchOptions = {},
): string | undefined {
  const local = branches.filter((branch) => branch.isLocal)
  const defaultRemotes = new Set(remotes.filter((remote) => remote.isDefault).map((remote) => remote.name))
  const rank = (remote: string | undefined): number => {
    if (remote && defaultRemotes.has(remote)) return 0
    if (remote === 'origin') return 1
    return 2
  }

  const orderedRemoteBranches = branches
    .filter((branch) => branch.isRemote)
    .sort((a, b) => rank(a.remote) - rank(b.remote) || a.name.localeCompare(b.name))

  const orderedRemoteHeads = refs
    .filter((ref) => ref.type === 'remote' && ref.remoteBranch === 'HEAD')
    .sort((a, b) => rank(a.remote) - rank(b.remote) || (a.remote ?? '').localeCompare(b.remote ?? ''))
    .map((ref) => remoteHeadBranch(ref, orderedRemoteBranches))
    .filter((branch): branch is Branch => Boolean(branch))

  const candidates: { name: string; remoteBranch?: Branch }[] = [
    ...(gitflow?.develop ? [{ name: gitflow.develop }] : []),
    ...orderedRemoteHeads.map((branch) => ({ name: branch.shortName, remoteBranch: branch })),
    ...(gitflow?.main ? [{ name: gitflow.main }] : []),
    { name: 'main' },
    { name: 'master' },
  ]

  for (const candidate of candidates) {
    const localMatch = local.find((item) => item.name === candidate.name)
    if (localMatch) {
      if (localMatch.name !== options.exclude) return localMatch.name
      continue
    }
    if (options.localOnly) continue
    const remoteMatch = candidate.remoteBranch ?? orderedRemoteBranches.find((item) => item.shortName === candidate.name)
    if (remoteMatch && remoteMatch.name !== options.exclude) return remoteMatch.name
  }

  const current = local.find((branch) => branch.isCurrent)?.name
  return current && current !== options.exclude ? current : undefined
}
