import type { Branch, GitflowConfig, Ref, Remote } from '@opengit/core'

/** What is known of the branches, refs, and remotes of a repository, enough to name its default branch. */
export interface DefaultBranchSource {
  branches: readonly Branch[]
  refs: readonly Ref[]
  remotes?: readonly Remote[]
  /** Gitflow's configuration, while it is initialised in the repository. */
  gitflow: GitflowConfig | null
  /** Explicit per-repository default branch override (`opengit.defaultBranch`), if configured. */
  defaultBranchOverride?: string | null
}

/** Options that constrain how `defaultBranchName` picks a candidate. */
export interface DefaultBranchOptions {
  /** Only return local branches (never remote-tracking names such as `origin/develop`). */
  localOnly?: boolean
  /** Exclude a branch name (e.g. the branch being compared or used as PR head). */
  exclude?: string
}

/** Where the effective default branch resolution came from. */
export type DefaultBranchSourceKind = 'override' | 'gitflow' | 'remote-head' | 'fallback' | 'current' | 'none'

/** Detailed breakdown of the effective default branch and any configured override. */
export interface DefaultBranchResolution {
  /** Effective branch name resolved across override and automatic detection. */
  branch: string | undefined
  /** Which source produced `branch`. */
  source: DefaultBranchSourceKind
  /** Normalized override value from config, or null when unset/empty. */
  override: string | null
  /** True when `override` is set but matches no existing local or remote-tracking branch. */
  overrideStale: boolean
  /** Branch that automatic detection would choose with no override. */
  autoBranch: string | undefined
  /** Source kind for `autoBranch`. */
  autoSource: Exclude<DefaultBranchSourceKind, 'override'>
}

function normalizeOverride(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const stripped = trimmed.startsWith('refs/heads/') ? trimmed.slice('refs/heads/'.length) : trimmed
  return stripped || null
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

interface Candidate {
  name: string
  kind: Exclude<DefaultBranchSourceKind, 'current' | 'none'>
  remoteBranch?: Branch
}

function buildOrdered(branches: readonly Branch[], refs: readonly Ref[], remotes: readonly Remote[]) {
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

  return { local, orderedRemoteBranches, orderedRemoteHeads }
}

function resolveFromCandidates(
  candidates: readonly Candidate[],
  local: readonly Branch[],
  orderedRemoteBranches: readonly Branch[],
  options: DefaultBranchOptions = {},
): { name: string; kind: DefaultBranchSourceKind } | undefined {
  for (const candidate of candidates) {
    const localMatch = local.find((item) => item.name === candidate.name)
    if (localMatch) {
      if (localMatch.name !== options.exclude) return { name: localMatch.name, kind: candidate.kind }
      continue
    }
    if (options.localOnly) continue
    const remoteMatch = candidate.remoteBranch ?? orderedRemoteBranches.find((item) => item.shortName === candidate.name)
    if (remoteMatch && remoteMatch.name !== options.exclude) return { name: remoteMatch.name, kind: candidate.kind }
  }

  const current = local.find((branch) => branch.isCurrent)?.name
  return current && current !== options.exclude ? { name: current, kind: 'current' } : undefined
}

/**
 * The branch work in the repository starts from: an explicit override if set and
 * present, else the develop branch of an initialised Gitflow, else the remote's
 * default branch, else Gitflow's main, `main`, or `master`, else the branch
 * checked out. A local branch is preferred over a remote-tracking one of the same
 * name; the remote-tracking name comes back when there is no local branch for it
 * (unless `localOnly` is set).
 */
export function defaultBranchName(
  { branches = [], refs = [], remotes = [], gitflow = null, defaultBranchOverride = null }: DefaultBranchSource,
  options: DefaultBranchOptions = {},
): string | undefined {
  const { local, orderedRemoteBranches, orderedRemoteHeads } = buildOrdered(branches, refs, remotes)
  const override = normalizeOverride(defaultBranchOverride)

  const candidates: Candidate[] = [
    ...(override ? [{ name: override, kind: 'override' as const }] : []),
    ...(gitflow?.develop ? [{ name: gitflow.develop, kind: 'gitflow' as const }] : []),
    ...orderedRemoteHeads.map((branch) => ({ name: branch.shortName, kind: 'remote-head' as const, remoteBranch: branch })),
    ...(gitflow?.main ? [{ name: gitflow.main, kind: 'gitflow' as const }] : []),
    { name: 'main', kind: 'fallback' },
    { name: 'master', kind: 'fallback' },
  ]

  return resolveFromCandidates(candidates, local, orderedRemoteBranches, options)?.name
}

/** Describe the effective default branch, its source, and whether a configured override is stale. */
export function describeDefaultBranch({
  branches = [],
  refs = [],
  remotes = [],
  gitflow = null,
  defaultBranchOverride = null,
}: DefaultBranchSource): DefaultBranchResolution {
  const { local, orderedRemoteBranches, orderedRemoteHeads } = buildOrdered(branches, refs, remotes)
  const override = normalizeOverride(defaultBranchOverride)

  const autoCandidates: Candidate[] = [
    ...(gitflow?.develop ? [{ name: gitflow.develop, kind: 'gitflow' as const }] : []),
    ...orderedRemoteHeads.map((branch) => ({ name: branch.shortName, kind: 'remote-head' as const, remoteBranch: branch })),
    ...(gitflow?.main ? [{ name: gitflow.main, kind: 'gitflow' as const }] : []),
    { name: 'main', kind: 'fallback' },
    { name: 'master', kind: 'fallback' },
  ]
  const autoResolved = resolveFromCandidates(autoCandidates, local, orderedRemoteBranches)
  const autoBranch = autoResolved?.name
  const autoSource = (autoResolved?.kind ?? 'none') as Exclude<DefaultBranchSourceKind, 'override'>

  if (override) {
    const matchedLocal = local.find((item) => item.name === override)
    const matchedRemote = matchedLocal ? undefined : orderedRemoteBranches.find((item) => item.shortName === override)
    const matchedName = matchedLocal?.name ?? matchedRemote?.name
    if (matchedName) {
      return {
        branch: matchedName,
        source: 'override',
        override,
        overrideStale: false,
        autoBranch,
        autoSource,
      }
    }
    return {
      branch: autoBranch,
      source: autoSource,
      override,
      overrideStale: true,
      autoBranch,
      autoSource,
    }
  }

  return {
    branch: autoBranch,
    source: autoSource,
    override: null,
    overrideStale: false,
    autoBranch,
    autoSource,
  }
}

/** Minimal worktree/checkout shape needed to locate which live checkout holds the default branch. */
export interface DefaultBranchCheckoutCandidate {
  path: string
  name?: string
  branch?: string
  isMain?: boolean
  isBare?: boolean
  prunable?: boolean
  missing?: boolean
}

/** Result of resolving the repository's default branch to a live checkout worktree. */
export interface DefaultBranchCheckoutResolution<T extends DefaultBranchCheckoutCandidate = DefaultBranchCheckoutCandidate> {
  /** Effective default branch name (honoring `opengit.defaultBranch`), if one could be resolved. */
  branch: string | undefined
  /** Which source produced `branch`. */
  source: DefaultBranchSourceKind
  /** Live checkout currently holding `branch`, or null when no live checkout has it checked out. */
  checkout: T | null
  /** True when `checkout` is the same path as `currentCwd`. */
  isCurrent: boolean
}

function normalizePathKey(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
}

/**
 * Resolve which live checkout currently holds the repository's default branch,
 * honoring `opengit.defaultBranch` and the existing automatic default-branch precedence.
 */
export function resolveDefaultBranchCheckout<T extends DefaultBranchCheckoutCandidate>(
  source: DefaultBranchSource,
  checkouts: readonly T[],
  currentCwd: string,
): DefaultBranchCheckoutResolution<T> {
  const resolved = describeDefaultBranch(source)
  if (!resolved.branch) {
    return { branch: undefined, source: resolved.source, checkout: null, isCurrent: false }
  }
  const localMatch = (source.branches ?? []).find((branch) => branch.isLocal && branch.name === resolved.branch)
  if (!localMatch) {
    return { branch: resolved.branch, source: resolved.source, checkout: null, isCurrent: false }
  }
  const live = checkouts.filter((item) => !item.isBare && !item.prunable && !item.missing && item.branch === localMatch.name)
  const checkout = live.find((item) => item.isMain) ?? live[0] ?? null
  const isCurrent = checkout ? normalizePathKey(checkout.path) === normalizePathKey(currentCwd) : false
  return {
    branch: localMatch.name,
    source: resolved.source,
    checkout,
    isCurrent,
  }
}
