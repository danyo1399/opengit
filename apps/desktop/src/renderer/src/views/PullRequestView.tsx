/**
 * A pull request on GitHub read in the app: what it says, its checks and reviews, the conversation, and
 * what can be done with it here: comment, review, merge, close or reopen, check out, and see its changes.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, CircleDot, ExternalLink, FileDiff, GitBranch, Link2, MinusCircle, RefreshCw, X } from 'lucide-react'
import type { MergeMethod, PullRequestCheck, PullRequestDetails, PullRequestReview } from '@shared/types'
import { resolvePullRequestMergeMethod } from '@shared/settings'
import { api, errorMessage } from '@renderer/api/client'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { checkoutPullRequest, showPullRequestChanges } from '@renderer/state/actions/github'
import { copyText } from '@renderer/state/actions/repository'
import { useApp } from '@renderer/state/appStore'
import { useForge } from '@renderer/state/forge'
import { onProposalsChanged, proposalsChanged } from '@renderer/state/graphGitHub'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { confirm } from '@renderer/ui/confirm'
import { EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { openExternalUrl } from '@renderer/util/externalLinks'
import { relativeTime } from '@renderer/util/format'
import { stableSnapshot } from '@renderer/util/issues'
import { pullRequestRefreshInterval, pullRequestSummaryChanged, reviewerStates, shouldRefreshOnFocus } from '@renderer/util/pullRequests'
import { ViewFrame } from './RepoView'
import '../styles/issues.css'
import '../styles/pull-request.css'

const METHOD_LABELS: Record<MergeMethod, string> = { merge: 'Create a merge commit', squash: 'Squash and merge', rebase: 'Rebase and merge' }

/** What a pull request's state is called, and how it is marked. */
function stateOf(pullRequest: PullRequestDetails): { label: string; tone: string } {
  if (pullRequest.state === 'merged') return { label: 'Merged', tone: 'og-badge--accent' }
  if (pullRequest.state === 'closed') return { label: 'Closed', tone: 'og-badge--danger' }
  return pullRequest.draft ? { label: 'Draft', tone: '' } : { label: 'Open', tone: 'og-badge--ok' }
}

const REVIEW_WORDS: Record<PullRequestReview['state'], string> = {
  APPROVED: 'approved these changes',
  CHANGES_REQUESTED: 'requested changes',
  COMMENTED: 'reviewed',
  DISMISSED: 'reviewed (dismissed)',
  PENDING: 'started a review',
}

function CheckIcon({ status }: { status: PullRequestCheck['status'] }) {
  if (status === 'success') return <Check className="og-prview__icon og-prview__icon--ok" aria-label="Passed" />
  if (status === 'failure') return <X className="og-prview__icon og-prview__icon--bad" aria-label="Failed" />
  if (status === 'pending') return <CircleDot className="og-prview__icon og-prview__icon--wait" aria-label="Running" />
  return <MinusCircle className="og-prview__icon" aria-label={status === 'skipped' ? 'Skipped' : 'Neutral'} />
}

function Avatar({ url }: { url: string }) {
  return url ? <img className="og-prview__avatar" src={url} alt="" width={20} height={20} /> : null
}

export function PullRequestView({ number }: { number: number }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const forge = useForge(repoPath)
  const [pullRequest, setPullRequest] = useState<PullRequestDetails | null>(null)
  const [error, setError] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const preferredMergeMethod = useApp((state) => state.settings.pullRequestMergeMethod)
  const updateSettings = useApp((state) => state.updateSettings)
  const method = resolvePullRequestMergeMethod(preferredMergeMethod, pullRequest?.mergeMethods ?? [])

  const mountedRef = useRef(true)
  const requestIdRef = useRef(0)
  const activeLoadsRef = useRef<Set<number>>(new Set())
  const busyRef = useRef(false)
  const pullRequestRef = useRef<PullRequestDetails | null>(null)
  const snapshotRef = useRef('')
  const lastLoadedAtRef = useRef(0)
  const failuresRef = useRef(0)
  const timerRef = useRef<number | undefined>(undefined)
  const loadRef = useRef<(mode: 'initial' | 'manual' | 'background') => Promise<void>>(async () => undefined)

  const clearTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
  }, [])

  const scheduleNext = useCallback(
    (current: PullRequestDetails | null) => {
      clearTimer()
      if (!mountedRef.current) return
      const delay = pullRequestRefreshInterval(current, failuresRef.current)
      if (delay === null) return
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined
        void loadRef.current('background')
      }, delay)
    },
    [clearTimer],
  )

  const load = useCallback(
    async (mode: 'initial' | 'manual' | 'background'): Promise<void> => {
      if (mode === 'background' && (activeLoadsRef.current.has(requestIdRef.current) || busyRef.current)) {
        scheduleNext(pullRequestRef.current)
        return
      }
      clearTimer()
      const id = ++requestIdRef.current
      activeLoadsRef.current.add(id)
      if (mode === 'manual') setRefreshing(true)
      try {
        const read = await api.github.viewPullRequest(repoPath, number)
        if (!mountedRef.current || id !== requestIdRef.current) return
        failuresRef.current = 0
        lastLoadedAtRef.current = Date.now()
        const nextSnapshot = stableSnapshot(read)
        if (nextSnapshot !== snapshotRef.current || mode === 'manual') {
          const previous = pullRequestRef.current
          snapshotRef.current = nextSnapshot
          pullRequestRef.current = read
          setPullRequest(read)
          if (previous && pullRequestSummaryChanged(previous, read)) proposalsChanged(repoPath)
        }
        setError('')
        scheduleNext(pullRequestRef.current)
      } catch (cause) {
        if (!mountedRef.current || id !== requestIdRef.current) return
        if (mode === 'initial' || (mode === 'manual' && !pullRequestRef.current)) {
          setError(errorMessage(cause))
        } else if (mode === 'manual') {
          toast('error', 'Could not refresh pull request', errorMessage(cause))
          scheduleNext(pullRequestRef.current)
        } else {
          failuresRef.current += 1
          scheduleNext(pullRequestRef.current)
        }
      } finally {
        activeLoadsRef.current.delete(id)
        if (mode === 'manual' && mountedRef.current) setRefreshing(false)
      }
    },
    [repoPath, number, clearTimer, scheduleNext],
  )
  loadRef.current = load

  useEffect(() => {
    mountedRef.current = true
    requestIdRef.current += 1
    clearTimer()
    failuresRef.current = 0
    lastLoadedAtRef.current = 0
    snapshotRef.current = ''
    pullRequestRef.current = null
    setPullRequest(null)
    setError('')
    setRefreshing(false)
    void load('initial')
    return () => {
      mountedRef.current = false
      requestIdRef.current += 1
      clearTimer()
    }
  }, [load, clearTimer])

  useEffect(() => {
    const onFocus = () => {
      if (pullRequestRef.current && shouldRefreshOnFocus(lastLoadedAtRef.current, Date.now())) {
        void load('background')
      }
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [load])

  useEffect(
    () =>
      onProposalsChanged((changed) => {
        if (changed === repoPath && !busyRef.current && pullRequestRef.current) {
          void load('background')
        }
      }),
    [repoPath, load],
  )

  /** Do something to the pull request; what GitHub answers is the pull request as it stands afterwards. */
  const act = async (doing: string, done: string, run: () => Promise<PullRequestDetails>): Promise<boolean> => {
    busyRef.current = true
    setBusy(true)
    clearTimer()
    try {
      const next = await run()
      if (mountedRef.current) {
        requestIdRef.current += 1
        failuresRef.current = 0
        lastLoadedAtRef.current = Date.now()
        snapshotRef.current = stableSnapshot(next)
        pullRequestRef.current = next
        setPullRequest(next)
        // Merged, closed, reopened or reviewed, it may join or leave the list of open ones, or change its marks there.
        proposalsChanged(repoPath)
        toast('success', done)
      }
      return true
    } catch (cause) {
      toast('error', `Could not ${doing}`, errorMessage(cause))
      return false
    } finally {
      busyRef.current = false
      if (mountedRef.current) {
        setBusy(false)
        scheduleNext(pullRequestRef.current)
      }
    }
  }

  const review = (event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT', doing: string, done: string): void =>
    void act(doing, done, () => api.github.reviewPullRequest(repoPath, number, { event, body: text.trim() })).then((ok) => ok && setText(''))

  const merge = async (): Promise<void> => {
    if (!pullRequest) return
    const confirmed = await confirm({
      title: `Merge pull request #${number}?`,
      description: `${METHOD_LABELS[method]}: ${pullRequest.head.label} into ${pullRequest.base.ref}, on GitHub. This cannot be undone here.`,
      confirmLabel: METHOD_LABELS[method],
    })
    if (confirmed) await act('merge the pull request', `Pull request #${number} merged`, () => api.github.mergePullRequest(repoPath, number, { method }))
  }

  const timeline = useMemo(() => {
    if (!pullRequest) return []
    const entries = [
      ...pullRequest.comments.map((comment) => ({ kind: 'comment' as const, at: comment.createdAt, author: comment.author, avatar: comment.authorAvatarUrl, body: comment.body, state: null })),
      ...pullRequest.reviews
        // A review with nothing said and nothing decided is the container of line comments, which are read on GitHub.
        .filter((item) => item.state !== 'PENDING' && (item.body.trim() || item.state !== 'COMMENTED'))
        .map((item) => ({ kind: 'review' as const, at: item.submittedAt, author: item.author, avatar: item.authorAvatarUrl, body: item.body, state: item.state })),
    ]
    return entries.sort((a, b) => a.at - b.at)
  }, [pullRequest])

  const openFile = useCallback((file: string) => store.getState().openView({ kind: 'file', path: file }), [store])

  const state = pullRequest ? stateOf(pullRequest) : null
  const reviewers = pullRequest ? reviewerStates(pullRequest) : []
  const open = pullRequest?.state === 'open'
  return (
    <ViewFrame
      className="og-issue og-prview"
      title={
        pullRequest ? (
          <span data-testid="pull-request-title">
            <span className="og-faint">#{pullRequest.number}</span> {pullRequest.title}
          </span>
        ) : (
          `Pull request #${number}`
        )
      }
      onBack={() => store.getState().closeView()}
      actions={
        pullRequest && (
          <>
            <IconButton icon={RefreshCw} label="Refresh pull request" busy={refreshing} disabled={busy} onClick={() => void load('manual')} data-testid="pull-request-refresh" />
            <Button size="sm" icon={FileDiff} onClick={() => void showPullRequestChanges(store, pullRequest)} data-testid="pull-request-changes">
              View changes
            </Button>
            <Button size="sm" icon={GitBranch} onClick={() => void checkoutPullRequest(store, pullRequest, forge)}>
              Check out
            </Button>
            <IconButton icon={Link2} label="Copy link" onClick={() => void copyText(pullRequest.url, 'Link')} />
            <IconButton icon={ExternalLink} label="Open on GitHub" onClick={() => void openExternalUrl(pullRequest.url, 'Could not open on GitHub')} />
          </>
        )
      }
    >
      {!pullRequest && !error && <EmptyState title="Loading…" />}
      {error && !pullRequest && (
        <EmptyState title={`Pull request #${number} could not be read`} actions={<Button onClick={() => void load('initial')}>Try again</Button>}>
          {error}
        </EmptyState>
      )}
      {pullRequest && state && (
        <article className="og-issue__article" data-testid="pull-request-view">
          <header className="og-issue__meta">
            <span className={cx('og-badge', state.tone)} data-testid="pull-request-state">
              {state.label}
            </span>
            <Avatar url={pullRequest.authorAvatarUrl} />
            <span>
              <span className="og-issue__author">{pullRequest.author}</span> wants to merge <code className="og-prview__ref">{pullRequest.head.label}</code> into{' '}
              <code className="og-prview__ref">{pullRequest.base.ref}</code> · opened {relativeTime(pullRequest.createdAt)}
            </span>
            <span className="og-prview__stat">
              <span className="og-prview__add">+{pullRequest.additions}</span> <span className="og-prview__del">−{pullRequest.deletions}</span> in {pullRequest.changedFiles}{' '}
              {pullRequest.changedFiles === 1 ? 'file' : 'files'}
            </span>
            {pullRequest.mergeable === 'CONFLICTING' && open && (
              <span className="og-badge og-badge--warning">
                <AlertTriangle className="og-prview__badge-icon" aria-hidden /> Conflicts
              </span>
            )}
          </header>

          <dl className="og-prview__facts">
            <div>
              <dt>Reviewers</dt>
              <dd data-testid="pull-request-reviewers">
                {reviewers.length === 0
                  ? 'None'
                  : reviewers.map((item) => (
                      <span key={item.who} className={cx('og-prview__reviewer', `og-prview__reviewer--${item.state.toLowerCase()}`)}>
                        {item.who}
                        <span className="og-faint"> {item.state === 'APPROVED' ? 'approved' : item.state === 'CHANGES_REQUESTED' ? 'requested changes' : item.state === 'REQUESTED' ? 'awaiting' : 'commented'}</span>
                      </span>
                    ))}
              </dd>
            </div>
            <div>
              <dt>Assignees</dt>
              <dd>{pullRequest.assignees.length ? pullRequest.assignees.join(', ') : 'None'}</dd>
            </div>
            <div>
              <dt>Labels</dt>
              <dd>
                {pullRequest.labels.length
                  ? pullRequest.labels.map((label) => (
                      <span key={label} className="og-badge og-badge--accent">
                        {label}
                      </span>
                    ))
                  : 'None'}
              </dd>
            </div>
            {pullRequest.checkRuns.length > 0 && (
              <div>
                <dt>Checks</dt>
                <dd className="og-prview__checks" data-testid="pull-request-checks">
                  {pullRequest.checkRuns.map((check, index) => (
                    <button
                      key={`${check.name}:${index}`}
                      type="button"
                      className="og-prview__check"
                      disabled={!check.url}
                      data-tip={check.url ? 'Open on GitHub' : undefined}
                      onClick={() => check.url && void openExternalUrl(check.url, 'Could not open on GitHub')}
                    >
                      <CheckIcon status={check.status} />
                      {check.name}
                    </button>
                  ))}
                </dd>
              </div>
            )}
          </dl>

          {pullRequest.body.trim() ? (
            <div className="og-issue__text">
              <MarkdownView source={pullRequest.body} path="" repoPath={repoPath} onOpenFile={openFile} />
            </div>
          ) : (
            <p className="og-muted og-issue__text">No description.</p>
          )}

          {timeline.length > 0 && (
            <section className="og-issue__comments" aria-label="Conversation">
              <h2 className="og-issue__heading">Conversation</h2>
              {timeline.map((entry, index) => (
                <div key={`${entry.at}:${index}`} className="og-issue__comment" data-testid={entry.kind === 'review' ? 'pull-request-review' : 'pull-request-comment'}>
                  <div className="og-issue__who">
                    <Avatar url={entry.avatar} />
                    <span className="og-issue__author">{entry.author}</span>
                    {entry.state && <span className={cx('og-prview__said', `og-prview__said--${entry.state.toLowerCase()}`)}>{REVIEW_WORDS[entry.state]}</span>}
                    <span className="og-issue__when">{relativeTime(entry.at)}</span>
                  </div>
                  {entry.body.trim() && <MarkdownView source={entry.body} path="" repoPath={repoPath} onOpenFile={openFile} />}
                </div>
              ))}
            </section>
          )}

          {open && (
            <section className="og-prview__merge" aria-label="Merge" data-testid="pull-request-merge">
              {pullRequest.draft ? (
                <>
                  <p className="og-muted og-prview__draft-note">This pull request is a draft. Mark it ready for review before it can be merged.</p>
                  <Button
                    variant="primary"
                    disabled={busy}
                    data-testid="pull-request-ready-button"
                    onClick={() =>
                      void act('mark the pull request ready for review', `Pull request #${number} marked ready for review`, () =>
                        api.github.markPullRequestReadyForReview(repoPath, number),
                      )
                    }
                  >
                    Ready for review
                  </Button>
                </>
              ) : pullRequest.mergeMethods.length === 0 ? (
                <p className="og-muted">The repository allows no way of merging.</p>
              ) : (
                <>
                  <select
                    className="og-select og-prview__method"
                    aria-label="Merge method"
                    value={method}
                    disabled={busy}
                    onChange={(event) => void updateSettings({ pullRequestMergeMethod: event.target.value as MergeMethod })}
                  >
                    {pullRequest.mergeMethods.map((item) => (
                      <option key={item} value={item}>
                        {METHOD_LABELS[item]}
                      </option>
                    ))}
                  </select>
                  <Button variant="primary" disabled={busy || pullRequest.mergeable === 'CONFLICTING'} data-testid="pull-request-merge-button" onClick={() => void merge()}>
                    Merge pull request
                  </Button>
                  {pullRequest.mergeable === 'CONFLICTING' && <span className="og-muted">Resolve the conflicts first.</span>}
                </>
              )}
            </section>
          )}

          <div className="og-issue__composer">
            <textarea
              className="og-textarea og-issue__comment-box"
              aria-label="Write a comment or review"
              placeholder="Write a comment, or what a review says…"
              rows={3}
              value={text}
              disabled={busy}
              onChange={(event) => setText(event.target.value)}
            />
            <div className="og-issue__actions">
              {pullRequest.state !== 'merged' && (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void act(
                      open ? 'close the pull request' : 'reopen the pull request',
                      open ? `Pull request #${number} closed` : `Pull request #${number} reopened`,
                      () => api.github.setPullRequestState(repoPath, number, open ? 'closed' : 'open'),
                    )
                  }
                >
                  {open ? 'Close pull request' : 'Reopen pull request'}
                </Button>
              )}
              {/* GitHub lets no one approve, or ask for changes to, their own pull request. */}
              {open && !pullRequest.isAuthor && (
                <>
                  <Button size="sm" disabled={busy || !text.trim()} data-testid="pull-request-request-changes" onClick={() => review('REQUEST_CHANGES', 'request changes', 'Changes requested')}>
                    Request changes
                  </Button>
                  <Button size="sm" disabled={busy} data-testid="pull-request-approve" onClick={() => review('APPROVE', 'approve the pull request', 'Pull request approved')}>
                    Approve
                  </Button>
                </>
              )}
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !text.trim()}
                data-testid="pull-request-comment-send"
                onClick={() => void act('add the comment', 'Comment added', () => api.github.commentOnPullRequest(repoPath, number, text.trim())).then((ok) => ok && setText(''))}
              >
                Comment
              </Button>
            </div>
          </div>
        </article>
      )}
    </ViewFrame>
  )
}
