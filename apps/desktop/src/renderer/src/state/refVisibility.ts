/**
 * Which refs the commit graph shows. Auto mode follows the current branch,
 * its upstream, its base branch, and any pinned branches; hiding a ref takes
 * its own commits out of the graph, soloing refs leaves only theirs in it.
 * Neither changes the repository: the choice is kept per repository, and lasts until changed.
 */
import type { Branch, Head, Ref, Stash } from '@opengit/core'
import { pathKey } from '@renderer/util/paths'

export interface RefVisibility {
  /** Follow the checked-out branch, its upstream, its base branch, and pinned branches. */
  auto: boolean
  /** Refs left out of the graph, by full name. A remote, or a whole kind of ref such as `refs/tags`, covers everything under it. */
  hidden: string[]
  /** While not empty, the only refs in the graph. */
  solo: string[]
}

export const NO_VISIBILITY: RefVisibility = { auto: false, hidden: [], solo: [] }

export interface AutoRefs {
  /** Revision args passed to `git log`. */
  revisions: string[]
  /** Full ref names (`refs/heads/...`, `refs/remotes/...`) whose labels stay visible in the graph. */
  refNames: string[]
  /** Short human-readable ref labels for tooltips. */
  labels: string[]
}

/** Active branch name for Auto mode: rebasing branch if detached mid-rebase, else checked-out branch. */
export function activeBranchForAuto(head: Head | null, rebasing?: string): string | null {
  if (rebasing) return rebasing
  if (head?.type === 'branch' || head?.type === 'unborn') return head.name
  return null
}

/** Resolve the ordered, deduplicated refs and revisions that Auto mode displays. */
export function resolveAutoRefs(input: {
  head: Head | null
  rebasing?: string
  branches: readonly Branch[]
  refs: readonly Ref[]
  baseRef: string | null
  pinnedRefs?: readonly string[]
}): AutoRefs {
  const { head, rebasing, branches, refs, baseRef, pinnedRefs } = input
  const branchName = activeBranchForAuto(head, rebasing)
  const refSet = new Set(refs.map((ref) => ref.name))

  const revisions: string[] = []
  const refNames: string[] = []
  const labels: string[] = []
  const seen = new Set<string>()

  const pushRef = (fullName: string, label: string) => {
    if (seen.has(fullName) || !refSet.has(fullName)) return
    seen.add(fullName)
    revisions.push(fullName)
    refNames.push(fullName)
    labels.push(label)
  }

  const pushBranchWithCounterpart = (fullRef: string) => {
    if (fullRef.startsWith('refs/remotes/')) {
      const remoteShort = fullRef.slice('refs/remotes/'.length)
      const remoteBranchName =
        refs.find((ref) => ref.name === fullRef)?.remoteBranch ??
        branches.find((branch) => branch.isRemote && branch.name === remoteShort)?.shortName ??
        (remoteShort.includes('/') ? remoteShort.slice(remoteShort.indexOf('/') + 1) : null)
      if (remoteBranchName) {
        pushRef(`refs/heads/${remoteBranchName}`, remoteBranchName)
      }
      pushRef(fullRef, remoteShort)
    } else if (fullRef.startsWith('refs/heads/')) {
      const localName = fullRef.slice('refs/heads/'.length)
      pushRef(fullRef, localName)
      const localBranch = branches.find((branch) => branch.isLocal && branch.name === localName)
      if (localBranch?.upstream && !localBranch.gone) {
        const upstreamRef = localBranch.upstreamRemote
          ? `refs/remotes/${localBranch.upstream}`
          : `refs/heads/${localBranch.upstream}`
        pushRef(upstreamRef, localBranch.upstream)
      }
    } else {
      pushRef(fullRef, fullRef.replace(/^refs\/(heads|remotes)\//, ''))
    }
  }

  if (branchName) {
    pushRef(`refs/heads/${branchName}`, branchName)
    const localBranch = branches.find((branch) => branch.isLocal && branch.name === branchName)
    if (localBranch?.upstream && !localBranch.gone) {
      const upstreamRef = localBranch.upstreamRemote
        ? `refs/remotes/${localBranch.upstream}`
        : `refs/heads/${localBranch.upstream}`
      pushRef(upstreamRef, localBranch.upstream)
    }
    if (baseRef) {
      pushBranchWithCounterpart(baseRef)
    }
  }

  for (const pinnedRef of pinnedRefs ?? []) {
    pushBranchWithCounterpart(pinnedRef)
  }

  if (head?.type === 'detached') {
    revisions.unshift('HEAD')
    if (!branchName) labels.unshift('HEAD')
  }

  if (revisions.length === 0) {
    revisions.push('HEAD')
    if (labels.length === 0 && branchName) labels.push(branchName)
  }

  return { revisions, refNames, labels }
}

/** A stash entry has no ref of its own in the ref list; this stands in for one. */
export const stashRef = (stash: Pick<Stash, 'sha'>): string => `refs/stash/${stash.sha}`

/** Full ref-prefix rule for a slash-delimited branch folder in the left panel. */
export function branchFolderRef(scope: 'heads' | 'remotes', path: string, remote?: string): string {
  return scope === 'heads' ? `refs/heads/${path}/` : `refs/remotes/${remote}/${path}/`
}

/** Whether a rule names a branch folder prefix (ending with `/`). */
const isFolder = (rule: string): boolean => rule.endsWith('/')

/** Whether a rule stands for a branch folder, a remote, or a whole kind of ref, and so covers every ref under it. */
const isGroup = (rule: string): boolean => {
  if (isFolder(rule)) return true
  const parts = rule.split('/')
  return parts.length === 2 || (parts[1] === 'remotes' && parts.length === 3)
}

/** Whether a rule covers a ref: the ref itself, or one under the folder, remote or kind of ref the rule names. */
export const covers = (rules: readonly string[], ref: string): boolean =>
  rules.some((rule) => {
    if (ref === rule) return true
    if (isFolder(rule)) return ref.startsWith(rule)
    return isGroup(rule) && ref.startsWith(`${rule}/`)
  })

/** Whether a rule is for a ref itself, or for anything under it. */
const within = (rule: string, prefix: string): boolean => rule === prefix || rule.startsWith(`${prefix}/`)

/** The rules that match something there is: a rule for a ref that is gone waits until a ref fits it again. */
function live(rules: readonly string[], refs: readonly Ref[], stashes: readonly Pick<Stash, 'sha'>[]): string[] {
  return rules.filter((rule) => refs.some((ref) => covers([rule], ref.name)) || stashes.some((stash) => covers([rule], stashRef(stash))))
}

/** The stash entries a set of rules covers, as the commits the graph draws them as. */
const stashCommits = (rules: readonly string[], stashes: readonly Pick<Stash, 'sha'>[]): string[] =>
  stashes.filter((stash) => covers(rules, stashRef(stash))).map((stash) => stash.sha)

/** Git's selectors, and the refs each stands for. */
const KINDS = [
  ['--branches', 'refs/heads'],
  ['--remotes', 'refs/remotes'],
  ['--tags', 'refs/tags'],
] as const

/** The name a rule stands for under a kind of ref: git matches it against the name with the kind's prefix left off. */
const underKind = (rule: string, prefix: string): string => {
  if (rule === prefix) return '*'
  if (isFolder(rule)) return `${rule.slice(prefix.length + 1)}*`
  return `${rule.slice(prefix.length + 1)}${isGroup(rule) ? '/*' : ''}`
}

/** The rules for refs that exist. The same object when none has to go. */
export function pruneRefVisibility(visibility: RefVisibility, refs: readonly Ref[], stashes: readonly Pick<Stash, 'sha'>[]): RefVisibility {
  const hidden = live(visibility.hidden, refs, stashes)
  const solo = live(visibility.solo, refs, stashes)
  return hidden.length === visibility.hidden.length && solo.length === visibility.solo.length ? visibility : { auto: visibility.auto, hidden, solo }
}

/**
 * The revisions the graph walks. In Auto mode, walks the resolved current,
 * upstream, base, and pinned refs (`autoRevisions`, falling back to `HEAD`). With a
 * solo rule, only the refs it covers. Otherwise every branch, remote, tag and
 * stash but the hidden ones: a hidden branch's own commits leave the graph,
 * while commits that another ref reaches stay. `HEAD` is always walked, so the
 * checked-out branch's history and the uncommitted changes above it remain to be seen.
 *
 * A hidden ref is left out of its kind's selector rather than excluded from
 * the walk: excluding a ref (`^ref`) takes every commit reachable from it,
 * the history it shares with other branches included.
 */
export function graphRevisions(
  visibility: RefVisibility,
  refs: readonly Ref[],
  stashes: readonly Pick<Stash, 'sha'>[],
  autoRevisions?: readonly string[],
): string[] {
  if (visibility.auto) {
    return autoRevisions && autoRevisions.length > 0 ? [...autoRevisions] : ['HEAD']
  }
  const hidden = live(visibility.hidden, refs, stashes)
  const solo = live(visibility.solo, refs, stashes)
  if (solo.length > 0) {
    // A remote or a whole kind of ref that is soloed names its refs by a pattern; anything else by name.
    const singles = solo.filter((rule) => !isGroup(rule))
    return [
      ...KINDS.flatMap(([selector, prefix]) => {
        if (solo.includes(prefix)) return [selector]
        const groups = solo.filter((rule) => isGroup(rule) && within(rule, prefix)).map((rule) => `${selector}=${underKind(rule, prefix)}`)
        const names = refs.filter((ref) => within(ref.name, prefix) && covers(singles, ref.name)).map((ref) => ref.name)
        return [...groups, ...names]
      }),
      ...stashCommits(solo, stashes),
    ]
  }
  const revisions: string[] = []
  for (const [selector, prefix] of KINDS) {
    // Git matches an exclusion against the name under the selector's prefix: `feature` for `--branches`.
    revisions.push(...hidden.filter((rule) => within(rule, prefix)).map((rule) => `--exclude=${underKind(rule, prefix)}`), selector)
  }
  revisions.push('HEAD', ...stashes.filter((stash) => !covers(hidden, stashRef(stash))).map((stash) => stash.sha))
  return revisions
}

const key = (repoPath: string): string => `opengit.ref-visibility:${repoPath}`
const autoKey = (repoKey: string): string => `opengit.ref-visibility-auto:${pathKey(repoKey)}`

/** Return a visibility configuration with `auto` set, clearing `solo` when Auto mode turns on. */
export function withAutoMode(visibility: RefVisibility, auto: boolean): RefVisibility {
  const solo = auto && visibility.solo.length > 0 ? [] : visibility.solo
  if (visibility.auto === auto && solo === visibility.solo) return visibility
  return !auto && visibility.hidden.length === 0 && solo.length === 0 ? NO_VISIBILITY : { auto, hidden: visibility.hidden, solo }
}

/** Persist the Auto branch filter setting (`true` or `false`) for the repository across worktrees and restarts. */
export function saveAutoMode(repoKey: string, auto: boolean): void {
  try {
    localStorage.setItem(autoKey(repoKey), JSON.stringify(auto))
  } catch {
    // Storage that is full or refused costs the choice its persistence, nothing else.
  }
}

/**
 * Read the repository's Auto branch filter setting from shared `commonDir` storage,
 * migrating any legacy per-worktree `ref-visibility` entry when needed. Returns null when unset or unreadable.
 */
export function readAutoMode(repoKey: string, legacyPaths?: readonly (string | null | undefined)[]): boolean | null {
  try {
    const raw = localStorage.getItem(autoKey(repoKey))
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (typeof parsed === 'boolean') return parsed
      } catch {
        // Ignore malformed canonical entry and fall back to legacy migration if available.
      }
    }
    if (legacyPaths) {
      const candidates = new Set<string>()
      for (const legacyPath of legacyPaths) {
        if (!legacyPath) continue
        candidates.add(legacyPath)
        candidates.add(pathKey(legacyPath))
      }
      for (const candidate of candidates) {
        try {
          const legacyRaw = localStorage.getItem(key(candidate))
          if (legacyRaw === null) continue
          const stored: unknown = JSON.parse(legacyRaw)
          if (stored && typeof stored === 'object' && typeof (stored as Record<string, unknown>).auto === 'boolean') {
            const auto = (stored as Record<string, unknown>).auto as boolean
            saveAutoMode(repoKey, auto)
            return auto
          }
        } catch {
          // Ignore malformed legacy entry and continue checking remaining candidates.
        }
      }
    }
    return null
  } catch {
    return null
  }
}

/** What was kept for the repository; nothing when nothing was, or what was there does not read back. */
export function loadRefVisibility(
  repoPath: string,
  repoKey?: string,
  legacyAutoPaths?: readonly (string | null | undefined)[],
): RefVisibility {
  let visibility = NO_VISIBILITY
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key(repoPath)) ?? 'null')
    if (stored && typeof stored === 'object') {
      const { auto, hidden, solo } = stored as Record<string, unknown>
      const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
      const parsed = { auto: auto === true, hidden: list(hidden), solo: list(solo) }
      visibility = !parsed.auto && parsed.hidden.length === 0 && parsed.solo.length === 0 ? NO_VISIBILITY : parsed
    }
  } catch {
    visibility = NO_VISIBILITY
  }
  if (!repoKey) return visibility
  const sharedAuto = readAutoMode(repoKey, legacyAutoPaths ?? [repoPath])
  return sharedAuto === null ? visibility : withAutoMode(visibility, sharedAuto)
}

export function saveRefVisibility(repoPath: string, visibility: RefVisibility): void {
  try {
    localStorage.setItem(key(repoPath), JSON.stringify(visibility))
  } catch {
    // Storage that is full or refused costs the choice its persistence, nothing else.
  }
}

/** Return a visibility configuration guaranteed to include `refName` (or all refs if `refName` is null). */
export function visibilityIncludingRef(visibility: RefVisibility, refName: string | null): RefVisibility {
  if (refName === null) {
    return visibility.auto || visibility.hidden.length > 0 || visibility.solo.length > 0 ? NO_VISIBILITY : visibility
  }
  const withoutCovered = (rules: readonly string[]): string[] => rules.filter((rule) => rule !== refName && !covers([refName], rule))
  const withoutRelated = (rules: readonly string[]): string[] =>
    rules.filter((rule) => !covers([rule], refName) && !covers([refName], rule))

  if (visibility.auto) {
    return { auto: false, solo: [], hidden: withoutRelated(visibility.hidden) }
  }
  if (visibility.solo.length > 0) {
    if (covers(visibility.solo, refName)) return visibility
    return { auto: false, hidden: withoutCovered(visibility.hidden), solo: [...withoutCovered(visibility.solo), refName] }
  }
  if (covers(visibility.hidden, refName)) {
    return { auto: false, solo: [], hidden: withoutRelated(visibility.hidden) }
  }
  return visibility
}
