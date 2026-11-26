/**
 * Which refs the commit graph shows. Auto mode follows the current branch,
 * its upstream, and its base branch; hiding a ref takes its own commits out
 * of the graph, soloing refs leaves only theirs in it. Neither changes the
 * repository: the choice is kept per repository, and lasts until changed.
 */
import type { Branch, Head, Ref, Stash } from '@opengit/core'

export interface RefVisibility {
  /** Follow the checked-out branch, its upstream, and its base branch. */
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
}): AutoRefs {
  const { head, rebasing, branches, refs, baseRef } = input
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
      pushRef(baseRef, baseRef.replace(/^refs\/(heads|remotes)\//, ''))
    }
  }

  if (head?.type === 'detached') {
    revisions.unshift('HEAD')
    if (labels.length === 0) labels.push('HEAD')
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
 * upstream and base refs (`autoRevisions`, falling back to `HEAD`). With a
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

/** What was kept for the repository; nothing when nothing was, or what was there does not read back. */
export function loadRefVisibility(repoPath: string): RefVisibility {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key(repoPath)) ?? 'null')
    if (!stored || typeof stored !== 'object') return NO_VISIBILITY
    const { auto, hidden, solo } = stored as Record<string, unknown>
    const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
    const visibility = { auto: auto === true, hidden: list(hidden), solo: list(solo) }
    return !visibility.auto && visibility.hidden.length === 0 && visibility.solo.length === 0 ? NO_VISIBILITY : visibility
  } catch {
    return NO_VISIBILITY
  }
}

export function saveRefVisibility(repoPath: string, visibility: RefVisibility): void {
  try {
    localStorage.setItem(key(repoPath), JSON.stringify(visibility))
  } catch {
    // Storage that is full or refused costs the choice its persistence, nothing else.
  }
}
