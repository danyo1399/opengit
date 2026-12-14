/**
 * What the commit graph shows of the service a repository is hosted on: which
 * branches have an open or recently merged pull request, and, on GitHub, the
 * avatars of commit authors. Both are asked for in the background and kept while
 * the app runs; the graph is drawn without them until they arrive.
 */
import { useEffect, useMemo, useState } from 'react'
import type { Commit } from '@opengit/core'
import { remoteHeadBranch } from '@shared/defaultBranch'
import type { PullRequest } from '@shared/types'
import { api } from '@renderer/api/client'
import { rebasingBranch, useRepo } from '@renderer/state/repoStore'
import { branchPullRequests, pullRequestsByBranch, shouldFetchMergedProposals } from '@renderer/util/pullRequests'
import { forgeOf, isGitHub, type Listed } from './forge'

/** How long a listing of pull requests is reused before it is asked for again. */
const FRESH_MS = 2 * 60_000

const listings = new Map<string, { at: number; key: string; settled: boolean; promise: Promise<Listed<PullRequest>> }>()
/** Told the repository whenever its listing is asked for anew, so that what shows it can read it again. */
const listeners = new Set<(path: string) => void>()

const mergedListings = new Map<string, { at: number; key: string; settled: boolean; promise: Promise<PullRequest[]> }>()
/** Told the repository whenever its merged listing is asked for anew. */
const mergedListeners = new Set<(path: string) => void>()

/**
 * The repository's open pull requests, or merge requests, as the panel lists
 * them unfiltered, shared by the panel and the graph for the same `key` (the
 * current commit). One still being asked for is always joined; one already
 * answered is reused while fresh, unless `force`d, as the panel does, which
 * lists anew each time it is asked to. A failure is not kept.
 */
export function openProposals(path: string, key: string, force = false): Promise<Listed<PullRequest>> {
  const cached = listings.get(path)
  if (cached && cached.key === key && (!cached.settled || (!force && Date.now() - cached.at < FRESH_MS))) return cached.promise
  const promise = forgeOf(path).then((forge) => (forge ? forge.listProposals(path, '') : { items: [], state: 'open', summary: '', unsupported: [] }))
  const entry = { at: Date.now(), key, settled: false, promise }
  listings.set(path, entry)
  void promise.then(
    () => void (entry.settled = true),
    () => void (entry.settled = true),
  )
  for (const listener of listeners) listener(path)
  promise.catch(() => {
    if (listings.get(path) === entry) listings.delete(path)
  })
  return promise
}

/**
 * Recently merged pull requests, or merge requests, for a repository, cached
 * and deduplicated by `key` (the current commit). Only items confirmed to have
 * `state === 'merged'` are retained. A failure is not kept.
 */
export function mergedProposals(path: string, key: string, force = false): Promise<PullRequest[]> {
  const cached = mergedListings.get(path)
  if (cached && cached.key === key && (!cached.settled || (!force && Date.now() - cached.at < FRESH_MS))) return cached.promise
  const promise = forgeOf(path).then(async (forge) => {
    if (!forge) return []
    const items = await forge.listMergedProposals(path)
    return items.filter((item) => item.state === 'merged')
  })
  const entry = { at: Date.now(), key, settled: false, promise }
  mergedListings.set(path, entry)
  void promise.then(
    () => void (entry.settled = true),
    () => void (entry.settled = true),
  )
  for (const listener of mergedListeners) listener(path)
  promise.catch(() => {
    if (mergedListings.get(path) === entry) mergedListings.delete(path)
  })
  return promise
}

/** Told the repository whenever one of its pull requests is made, merged, closed or reopened here, so that what lists them asks again. */
const changes = new Set<(path: string) => void>()

/** Say that the repository's pull requests changed here: the listing kept is dropped, and what shows one asks for it anew. */
export function proposalsChanged(path: string): void {
  listings.delete(path)
  mergedListings.delete(path)
  for (const listener of changes) listener(path)
}

/** Be told when the pull requests of a repository change here; returns what stops it. */
export function onProposalsChanged(listener: (path: string) => void): () => void {
  changes.add(listener)
  return () => void changes.delete(listener)
}

function useOpenProposals(path: string, refresh: string, enabled = true): { items: PullRequest[]; settled: boolean } {
  const scopeKey = `${path}\n${refresh}`
  const [state, setState] = useState<{ key: string; items: PullRequest[]; settled: boolean }>({ key: scopeKey, items: [], settled: false })
  useEffect(() => {
    if (!enabled) return
    let live = true
    const read = (): void =>
      void openProposals(path, refresh).then(
        (listing) => {
          if (live) setState({ key: scopeKey, items: listing.items.filter((item) => item.state === 'open'), settled: true })
        },
        () => {
          if (live) setState({ key: scopeKey, items: [], settled: true })
        },
      )
    read()
    const listener = (changed: string): void => {
      if (changed === path) read()
    }
    listeners.add(listener)
    const stop = onProposalsChanged(listener)
    return () => {
      live = false
      listeners.delete(listener)
      stop()
    }
  }, [path, refresh, enabled, scopeKey])
  return { items: state.key === scopeKey ? state.items : [], settled: enabled && state.key === scopeKey && state.settled }
}

function useMergedProposals(path: string, refresh: string, enabled: boolean): PullRequest[] {
  const scopeKey = `${path}\n${refresh}`
  const [state, setState] = useState<{ key: string; items: PullRequest[] }>({ key: scopeKey, items: [] })
  useEffect(() => {
    if (!enabled) return
    let live = true
    const read = (): void =>
      void mergedProposals(path, refresh).then(
        (items) => {
          if (live) setState({ key: scopeKey, items: items.filter((item) => item.state === 'merged') })
        },
        () => {
          if (live) setState({ key: scopeKey, items: [] })
        },
      )
    read()
    const listener = (changed: string): void => {
      if (changed === path) read()
    }
    mergedListeners.add(listener)
    const stop = onProposalsChanged(listener)
    return () => {
      live = false
      mergedListeners.delete(listener)
      stop()
    }
  }, [path, refresh, enabled, scopeKey])
  return state.key === scopeKey ? state.items : []
}

/**
 * Open and (when requested) merged pull requests of the repository by branch,
 * asked for again when `refresh` changes, as when the current commit does.
 */
export function useBranchProposals(
  path: string,
  refresh: string,
  options?: { includeMerged?: boolean },
): { open: Map<string, PullRequest>; merged: Map<string, PullRequest>; byBranch: Map<string, PullRequest>; openSettled: boolean } {
  const { items: openListed, settled: openSettled } = useOpenProposals(path, refresh)
  const mergedListed = useMergedProposals(path, refresh, Boolean(options?.includeMerged))
  const open = useMemo(() => pullRequestsByBranch(openListed), [openListed])
  const merged = useMemo(() => pullRequestsByBranch(mergedListed), [mergedListed])
  const byBranch = useMemo(() => branchPullRequests(openListed, mergedListed), [openListed, mergedListed])
  return { open, merged, byBranch, openSettled }
}

/** The open pull requests of the repository by branch, asked for again when `refresh` changes, as when the current commit does. */
export function useBranchPullRequests(path: string, refresh: string): Map<string, PullRequest> {
  return useBranchProposals(path, refresh).open
}

/**
 * Open and relevant merged pull requests for the active repository store,
 * automatically fetching merged PRs when linked worktrees exist or the current
 * non-default local branch has a remote counterpart and no open PR.
 */
export function useRepoPullRequests(options?: { alwaysMerged?: boolean }): {
  open: Map<string, PullRequest>
  merged: Map<string, PullRequest>
  byBranch: Map<string, PullRequest>
} {
  const path = useRepo((state) => state.path)
  const loaded = useRepo((state) => state.loaded)
  const loadError = useRepo((state) => state.loadError)
  const status = useRepo((state) => state.status)
  const branches = useRepo((state) => state.branches)
  const refs = useRepo((state) => state.refs)
  const gitflow = useRepo((state) => state.gitflow)
  const defaultBranchOverride = useRepo((state) => state.defaultBranchOverride)
  const worktrees = useRepo((state) => state.worktrees)
  const info = useRepo((state) => state.info)
  const rebasing = useRepo(rebasingBranch)
  const headSha = status && status.head.type !== 'unborn' ? status.head.sha : ''
  const ready = loaded && !loadError

  const { items: openListed, settled: openSettled } = useOpenProposals(path, headSha, ready)
  const open = useMemo(() => pullRequestsByBranch(openListed), [openListed])

  const defaultBranchNames = useMemo(() => {
    const names = new Set(['main', 'master'])
    if (defaultBranchOverride) names.add(defaultBranchOverride)
    if (gitflow?.develop) names.add(gitflow.develop)
    if (gitflow?.main) names.add(gitflow.main)
    for (const ref of refs) {
      const target = remoteHeadBranch(ref, branches)
      if (target) names.add(target.shortName)
    }
    return [...names]
  }, [refs, branches, gitflow, defaultBranchOverride])

  const currentBranch = useMemo(
    () => branches.find((branch) => branch.isLocal && (branch.isCurrent || branch.name === rebasing)),
    [branches, rebasing],
  )
  const linkedWorktreeCount = useMemo(() => worktrees.filter((worktree) => !worktree.isMain).length, [worktrees])
  const isLinkedWorktree = Boolean(info?.isLinkedWorktree)

  const includeMerged =
    ready &&
    (Boolean(options?.alwaysMerged) ||
      shouldFetchMergedProposals({
        linkedWorktreeCount,
        isLinkedWorktree,
        currentBranch,
        openPullRequests: open,
        openSettled,
        branches,
        defaultBranchNames,
      }))

  const mergedListed = useMergedProposals(path, headSha, includeMerged)
  const merged = useMemo(() => pullRequestsByBranch(mergedListed), [mergedListed])
  const byBranch = useMemo(() => branchPullRequests(openListed, mergedListed), [openListed, mergedListed])
  return { open, merged, byBranch }
}

/** Avatars found per repository, by email; null for an author GitHub knows no account of. */
const avatarsOf = new Map<string, Map<string, string | null>>()

/** How many authors are asked for at once. */
const AVATAR_ASK = 100

/** The GitHub avatars of the authors of `commits`, by email, while `enabled`; asked for those not yet known. */
export function useAuthorAvatars(path: string, commits: readonly Commit[], enabled: boolean): ReadonlyMap<string, string | null> {
  const known = avatarsOf.get(path) ?? new Map<string, string | null>()
  if (!avatarsOf.has(path)) avatarsOf.set(path, known)
  const [, setVersion] = useState(0)
  useEffect(() => {
    if (!enabled) return
    let live = true
    // One commit of each author not yet asked about.
    const asked = new Map<string, string>()
    for (const commit of commits) {
      const email = commit.author.email.toLowerCase()
      if (email && !known.has(email) && !asked.has(email)) asked.set(email, commit.sha)
      if (asked.size >= AVATAR_ASK) break
    }
    if (asked.size === 0) return
    // Marked as asked about now, so that the next render does not ask again.
    for (const email of asked.keys()) known.set(email, null)
    void (async () => {
      if (!isGitHub(await forgeOf(path).catch(() => null))) return
      const found = await api.github.avatars(path, [...asked].map(([email, sha]) => ({ email, sha }))).catch(() => ({}) as Record<string, string>)
      for (const [email, url] of Object.entries(found)) known.set(email.toLowerCase(), url)
      if (live && Object.keys(found).length > 0) setVersion((value) => value + 1)
    })()
    return () => {
      live = false
    }
  }, [path, commits, enabled, known])
  return known
}
