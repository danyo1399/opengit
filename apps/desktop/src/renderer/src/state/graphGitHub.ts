/**
 * What the commit graph shows of the service a repository is hosted on: which
 * branches have an open pull request, and, on GitHub, the avatars of commit
 * authors. Both are asked for in the background and kept while the app runs;
 * the graph is drawn without them until they arrive.
 */
import { useEffect, useMemo, useState } from 'react'
import type { Commit } from '@opengit/core'
import type { PullRequest } from '@shared/types'
import { api } from '@renderer/api/client'
import { pullRequestsByBranch } from '@renderer/util/pullRequests'
import { forgeOf, isGitHub, type Listed } from './forge'

/** How long a listing of open pull requests is reused before it is asked for again. */
const FRESH_MS = 2 * 60_000

const listings = new Map<string, { at: number; key: string; settled: boolean; promise: Promise<Listed<PullRequest>> }>()
/** Told the repository whenever its listing is asked for anew, so that what shows it can read it again. */
const listeners = new Set<(path: string) => void>()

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

/** Told the repository whenever one of its pull requests is made, merged, closed or reopened here, so that what lists them asks again. */
const changes = new Set<(path: string) => void>()

/** Say that the repository's pull requests changed here: the listing kept is dropped, and what shows one asks for it anew. */
export function proposalsChanged(path: string): void {
  listings.delete(path)
  for (const listener of changes) listener(path)
}

/** Be told when the pull requests of a repository change here; returns what stops it. */
export function onProposalsChanged(listener: (path: string) => void): () => void {
  changes.add(listener)
  return () => void changes.delete(listener)
}

/** The open pull requests of the repository by branch, asked for again when `refresh` changes, as when the current commit does. */
export function useBranchPullRequests(path: string, refresh: string): Map<string, PullRequest> {
  const [listed, setListed] = useState<PullRequest[]>([])
  useEffect(() => {
    let live = true
    // Where the service is not connected, the listing fails, and no branch is marked.
    const read = (): void =>
      void openProposals(path, refresh).then(
        (listing) => live && setListed(listing.items.filter((item) => item.state === 'open')),
        () => live && setListed([]),
      )
    read()
    // Listed anew elsewhere, as by the panel's refresh: read again, which reuses that listing.
    const listener = (changed: string): void => {
      if (changed === path) read()
    }
    listeners.add(listener)
    // Changed here, as by making one: the listing was dropped, so read asks for it anew.
    const stop = onProposalsChanged(listener)
    return () => {
      live = false
      listeners.delete(listener)
      stop()
    }
  }, [path, refresh])
  return useMemo(() => pullRequestsByBranch(listed), [listed])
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
