/** The open repository's proposed changes on the service it is hosted on, listed in the left panel: pull requests on GitHub, merge requests on GitLab. */
import { useEffect, useState } from 'react'
import { AlertTriangle, Check, CircleAlert, Eye, Plus, Search } from 'lucide-react'
import type { PullRequest } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { checkoutPullRequest, createPullRequestDialog, openOnGitHub, openProposal } from '@renderer/state/actions/github'
import { onProposalsChanged, openProposals, proposalsChanged } from '@renderer/state/graphGitHub'
import { isGitHub, listWords, useForge, type Proposals } from '@renderer/state/forge'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { openContextMenu, toast } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'

type Load =
  | { status: 'loading' }
  | { status: 'unavailable'; reason: string }
  | { status: 'ready'; forge: Proposals; pullRequests: PullRequest[]; slug: string; summary: string; unsupported: string[] }

/** How many are listed before pointing to the service for the rest. */
const SHOWN = 10

export function PullRequestsSection({ refreshKey = 0 }: { refreshKey?: number } = {}) {
  const store = useRepoStore()
  const path = useRepo((state) => state.path)
  // The service the repository is on: not known yet, neither, or one of them.
  const forge = useForge(path)
  const head = useRepo((state) => state.status?.head)
  // Reload whenever the current commit changes: pushes and pulls alter the list.
  const headSha = head && head.type !== 'unborn' ? head.sha : ''
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // The filter, in the service's own search syntax. It is asked of the service once typing pauses.
  const [filter, setFilter] = useState('')
  const [paused, setPaused] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setPaused(filter), 300)
    return () => clearTimeout(timer)
  }, [filter])
  // Getting ready to make one, as fetching the template and drafting the description, which can take a while.
  const [creating, setCreating] = useState(false)
  const [markingReady, setMarkingReady] = useState<Set<number>>(() => new Set())
  const create = async (): Promise<void> => {
    setCreating(true)
    try {
      await createPullRequestDialog(store)
    } finally {
      setCreating(false)
    }
  }
  const markReady = async (pullRequest: PullRequest): Promise<void> => {
    if (markingReady.has(pullRequest.number)) return
    setMarkingReady((prev) => new Set(prev).add(pullRequest.number))
    try {
      await api.github.markPullRequestReadyForReview(path, pullRequest.number)
      proposalsChanged(path)
      toast('success', `Pull request #${pullRequest.number} marked ready for review`)
    } catch (error) {
      toast('error', `Could not mark pull request #${pullRequest.number} ready for review`, errorMessage(error))
    } finally {
      setMarkingReady((prev) => {
        const next = new Set(prev)
        next.delete(pullRequest.number)
        return next
      })
    }
  }
  // One made, merged or closed here is listed anew.
  useEffect(() => onProposalsChanged((changed) => changed === path && setAttempt((value) => value + 1)), [path])

  useEffect(() => {
    // Until the service is known there is nothing to ask.
    if (forge === undefined) return
    let cancelled = false
    setLoad({ status: 'loading' })
    if (forge === null) {
      setLoad({ status: 'unavailable', reason: 'Available for repositories on GitHub, GitLab, Azure DevOps or Bitbucket.' })
      return
    }
    void (async () => {
      try {
        const connection = await forge.connection(path)
        if (cancelled) return
        if (!connection.ready) {
          setLoad({ status: 'unavailable', reason: connection.reason })
          return
        }
        // Unfiltered, the open ones are listed anew, and shared with the graph, which marks their branches.
        const listed = paused ? await forge.listProposals(path, paused) : await openProposals(path, headSha, true)
        if (!cancelled) setLoad({ status: 'ready', forge, pullRequests: listed.items, slug: connection.slug ?? '', summary: listed.summary, unsupported: listed.unsupported })
      } catch (error) {
        if (!cancelled) setLoad({ status: 'unavailable', reason: errorMessage(error) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [path, headSha, paused, attempt, refreshKey, forge])

  const words = forge?.words
  // On GitHub a pull request is read in the app; elsewhere on the service's own page.
  const open = (pullRequest: PullRequest): void => openProposal(store, pullRequest, forge)
  const menu = (pullRequest: PullRequest) => [
    ...(isGitHub(forge) ? [{ label: 'Open', onSelect: () => open(pullRequest) }] : []),
    ...(isGitHub(forge) && pullRequest.state === 'open' && pullRequest.draft
      ? [
          {
            label: 'Mark ready for review',
            disabled: markingReady.has(pullRequest.number),
            onSelect: () => void markReady(pullRequest),
          },
        ]
      : []),
    { label: 'Open in browser', onSelect: () => openOnGitHub(pullRequest.url) },
    { label: `Check out ${pullRequest.head.ref}`, onSelect: () => void checkoutPullRequest(store, pullRequest, forge) },
    { label: 'Copy link', onSelect: () => void navigator.clipboard.writeText(pullRequest.url) },
  ]

  return (
    <>
      <div className="og-side__controls">
        <div className="og-side__search og-prfilter">
          <Search className="og-side__search-icon" aria-hidden />
          <input
            className="og-input"
            placeholder={words?.filter ?? 'Filter…'}
            aria-label={`Filter ${words?.one ?? 'pull request'}s`}
            data-testid="pull-request-filter"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </div>
      </div>
      {load.status === 'loading' && (
        <div className="og-side__note">
          <Spinner />
          {words?.looking ?? 'Looking…'}
        </div>
      )}
      {load.status === 'unavailable' && <div className="og-side__note">{load.reason}</div>}
      {load.status === 'ready' && load.pullRequests.length === 0 && (
        <div className="og-side__note">{load.summary ? load.forge.words.noneMatching : load.forge.words.none}</div>
      )}
      {load.status === 'ready' &&
        load.pullRequests.slice(0, SHOWN).map((pullRequest) => (
          <div
            key={pullRequest.number}
            className="og-row og-pr"
            data-testid={`pull-request-${pullRequest.number}`}
            onClick={() => open(pullRequest)}
            onContextMenu={(event) => {
              event.preventDefault()
              openContextMenu(event, menu(pullRequest))
            }}
          >
            <span className="og-pr__number">#{pullRequest.number}</span>
            <span className="og-row__label og-truncate" data-tip={pullRequest.title}>
              {pullRequest.title}
            </span>
            {pullRequest.draft && <span className="og-badge">Draft</span>}
            {pullRequest.isReviewer && <Eye className="og-pr__flag" data-tip="Waiting for your review" aria-label="Waiting for your review" />}
            {pullRequest.state === 'open' && pullRequest.reviewDecision === 'APPROVED' && (
              <Check className="og-pr__flag og-pr__flag--ok" data-tip="Approved" aria-label="Approved" />
            )}
            {pullRequest.state === 'open' && pullRequest.reviewDecision === 'CHANGES_REQUESTED' && (
              <CircleAlert className="og-pr__flag og-pr__flag--danger" data-tip="Changes requested" aria-label="Changes requested" />
            )}
            {pullRequest.mergeable === 'CONFLICTING' && (
              <AlertTriangle className="og-pr__flag og-pr__flag--warning" data-tip="Has merge conflicts" aria-label="Has merge conflicts" />
            )}
            {pullRequest.state === 'open' && pullRequest.checks !== 'NONE' && (
              <span
                className={`og-pr__check og-pr__check--${pullRequest.checks.toLowerCase()}`}
                role="img"
                aria-label={pullRequest.checks === 'SUCCESS' ? 'Checks pass' : pullRequest.checks === 'FAILURE' ? 'Checks failing' : 'Checks pending'}
                data-tip={pullRequest.checks === 'SUCCESS' ? 'Checks pass' : pullRequest.checks === 'FAILURE' ? 'Checks failing' : 'Checks pending'}
              />
            )}
          </div>
        ))}
      {load.status === 'ready' && load.unsupported.length > 0 && (
        <div className="og-side__note" data-testid="pull-request-unsupported">
          {load.forge.words.on}’s list can filter by {listWords(load.unsupported)}, its command-line tool cannot.
        </div>
      )}
      {load.status === 'ready' && load.pullRequests.length > SHOWN && (
        <button type="button" className="og-side__note og-link" onClick={() => openOnGitHub(load.forge.proposalsPage(load.slug))}>
          and {load.pullRequests.length - SHOWN} more on {load.forge.words.on}
        </button>
      )}
      {load.status === 'ready' && (
        <div className="og-side__foot">
          <span className="og-truncate og-faint" data-testid="pull-request-summary">
            {load.slug}
            {load.summary ? ` · ${load.summary}` : ''}
          </span>
          <IconButton icon={Plus} label={load.forge.words.create} size="sm" busy={creating} onClick={() => void create()} />
        </div>
      )}
    </>
  )
}
