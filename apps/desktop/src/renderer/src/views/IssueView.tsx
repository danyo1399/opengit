/**
 * An issue read in the app: what it says, what was said about it, and a branch made for it. One of the
 * repository's service, by its number; or of Jira or Trello, by what each calls it.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Bot, ExternalLink, GitBranch, Link2, RefreshCw } from 'lucide-react'
import type { IssueDetails } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { triageIssueWithAgent } from '@renderer/state/actions/agents'
import { copyText } from '@renderer/state/actions/repository'
import { createBranchForIssue } from '@renderer/state/actions/github'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { useIssueSource, type IssueSource } from '@renderer/state/forge'
import { issueObserved, issuesChanged, issueScopeKey } from '@renderer/state/issueSync'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState } from '@renderer/ui/Misc'
import { relativeTime } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import { ISSUE_REFRESH_FOCUS_STALE_MS, issueRefreshInterval, issueSummaryChanged, stableSnapshot } from '@renderer/util/issues'
import { shouldRefreshOnFocus } from '@renderer/util/pullRequests'
import { ViewFrame } from './RepoView'
import '../styles/issues.css'

/** What an issue's state is called, and how it is marked. */
function stateOf(issue: IssueDetails): { label: string; tone: string } {
  if (issue.state === 'open') return { label: 'Open', tone: 'og-badge--ok' }
  return issue.stateReason === 'not planned' ? { label: 'Closed as not planned', tone: 'og-badge--warning' } : { label: 'Closed', tone: '' }
}

export function IssueView({ number, issueKey: key, tracker }: { number: number; issueKey?: string; tracker?: 'jira' | 'trello' }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  // Where the issue is asked of: the tracker it was opened from, the repository's service otherwise.
  const source = useIssueSource(repoPath, key, tracker)
  const scope = issueScopeKey(repoPath, tracker)
  const ref = key ?? String(number)
  const [issue, setIssue] = useState<IssueDetails | null>(null)
  const [error, setError] = useState('')
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  const mountedRef = useRef(true)
  const requestIdRef = useRef(0)
  const activeLoadsRef = useRef<Set<number>>(new Set())
  const busyRef = useRef(false)
  const issueRef = useRef<IssueDetails | null>(null)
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
    (current: IssueDetails | null) => {
      clearTimer()
      if (!mountedRef.current) return
      const delay = issueRefreshInterval(current, failuresRef.current)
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
      if (!source) return
      if (mode === 'background' && (activeLoadsRef.current.has(requestIdRef.current) || busyRef.current)) {
        scheduleNext(issueRef.current)
        return
      }
      clearTimer()
      const id = ++requestIdRef.current
      activeLoadsRef.current.add(id)
      if (mode === 'manual') setRefreshing(true)
      try {
        const read = await source.viewIssue(ref)
        if (!mountedRef.current || id !== requestIdRef.current) return
        failuresRef.current = 0
        lastLoadedAtRef.current = Date.now()
        const nextSnapshot = stableSnapshot(read)
        if (nextSnapshot !== snapshotRef.current || mode === 'manual') {
          const previous = issueRef.current
          snapshotRef.current = nextSnapshot
          issueRef.current = read
          setIssue(read)
          issueObserved(scope, read)
          if (previous && issueSummaryChanged(previous, read)) issuesChanged(scope)
        }
        setError('')
        scheduleNext(issueRef.current)
      } catch (cause) {
        if (!mountedRef.current || id !== requestIdRef.current) return
        if (mode === 'initial' || (mode === 'manual' && !issueRef.current)) {
          setError(errorMessage(cause))
        } else if (mode === 'manual') {
          toast('error', `Could not refresh ${source.one}`, errorMessage(cause))
          scheduleNext(issueRef.current)
        } else {
          failuresRef.current += 1
          scheduleNext(issueRef.current)
        }
      } finally {
        activeLoadsRef.current.delete(id)
        if (mode === 'manual' && mountedRef.current) setRefreshing(false)
      }
    },
    [ref, source, scope, clearTimer, scheduleNext],
  )
  loadRef.current = load

  useEffect(() => {
    mountedRef.current = true
    requestIdRef.current += 1
    clearTimer()
    failuresRef.current = 0
    lastLoadedAtRef.current = 0
    snapshotRef.current = ''
    issueRef.current = null
    setIssue(null)
    setError('')
    setRefreshing(false)
    if (source) void load('initial')
    return () => {
      mountedRef.current = false
      requestIdRef.current += 1
      clearTimer()
    }
  }, [load, clearTimer, source])

  useEffect(() => {
    const onFocus = () => {
      if (issueRef.current && shouldRefreshOnFocus(lastLoadedAtRef.current, Date.now(), ISSUE_REFRESH_FOCUS_STALE_MS)) {
        void load('background')
      }
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [load])

  /** Do something to the issue; what the service answers is the issue as it stands afterwards. */
  const act = async (doing: string, done: string, run: (service: IssueSource) => Promise<IssueDetails>): Promise<boolean> => {
    if (!source) return false
    busyRef.current = true
    setBusy(true)
    clearTimer()
    try {
      const next = await run(source)
      if (mountedRef.current) {
        requestIdRef.current += 1
        failuresRef.current = 0
        lastLoadedAtRef.current = Date.now()
        snapshotRef.current = stableSnapshot(next)
        issueRef.current = next
        setIssue(next)
        issueObserved(scope, next)
        issuesChanged(scope)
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
        scheduleNext(issueRef.current)
      }
    }
  }

  const openFile = useCallback((file: string) => store.getState().openView({ kind: 'file', path: file }), [store])

  const state = issue ? stateOf(issue) : null
  return (
    <ViewFrame
      className="og-issue"
      title={
        issue ? (
          <span data-testid="issue-title">
            <span className="og-faint">{issue.key ?? `#${issue.number}`}</span> {issue.title}
          </span>
        ) : (
          `Issue ${key ?? `#${number}`}`
        )
      }
      onBack={() => store.getState().closeView()}
      actions={
        issue && (
          <>
            <IconButton
              icon={RefreshCw}
              label={`Refresh ${source?.one ?? 'issue'}`}
              busy={refreshing}
              disabled={busy}
              onClick={() => void load('manual')}
              data-testid="issue-refresh"
            />
            <Button
              size="sm"
              icon={Bot}
              disabled={!source}
              onClick={() => source && void triageIssueWithAgent(store, { issue, details: issue, provider: source.kind })}
              data-testid="issue-triage-agent"
            >
              Triage with agent
            </Button>
            <Button size="sm" icon={GitBranch} onClick={() => void createBranchForIssue(store, issue)} data-testid="issue-branch">
              Create a branch for this issue
            </Button>
            <IconButton icon={Link2} label="Copy link" onClick={() => void copyText(issue.url, 'Link')} />
            <IconButton icon={ExternalLink} label={`Open on ${source?.on ?? 'the service'}`} onClick={() => void api.app.openExternal(issue.url)} />
          </>
        )
      }
    >
      {!issue && !error && <EmptyState title="Loading…" />}
      {error && !issue && (
        <EmptyState title={`Issue ${key ?? `#${number}`} could not be read`} actions={<Button onClick={() => void load('initial')}>Try again</Button>}>
          {error}
        </EmptyState>
      )}
      {issue && state && (
        <article className="og-issue__article" data-testid="issue-view">
          <header className="og-issue__meta">
            <span className={cx('og-badge', state.tone)} data-testid="issue-state">
              {state.label}
            </span>
            <span>
              <span className="og-issue__author">{issue.author}</span> opened this {relativeTime(issue.createdAt)}
            </span>
            {issue.labels.map((label) => (
              <span key={label} className="og-badge og-badge--accent">
                {label}
              </span>
            ))}
            {issue.assignees.length > 0 && <span className="og-truncate">assigned to {issue.assignees.join(', ')}</span>}
          </header>

          {issue.body.trim() ? (
            <div className="og-issue__text">
              <MarkdownView
                source={issue.body}
                // Links to files of the repository open them where this is; the rest goes to the browser.
                path=""
                repoPath={repoPath}
                onOpenFile={openFile}
              />
            </div>
          ) : (
            <p className="og-muted og-issue__text">No description.</p>
          )}

          {/* Read as far as its text, with what was said about it left out: said so, with the service's reason. */}
          {issue.commentsUnavailable && (
            <p className="og-muted og-issue__text" data-testid="issue-comments-unavailable">
              The comments could not be read: {issue.commentsUnavailable}
            </p>
          )}

          {issue.comments.length > 0 && (
            <section className="og-issue__comments" aria-label="Comments">
              <h2 className="og-issue__heading">
                {issue.comments.length} {issue.comments.length === 1 ? 'comment' : 'comments'}
              </h2>
              {issue.comments.map((entry, index) => (
                <div key={`${entry.createdAt}:${index}`} className="og-issue__comment" data-testid="issue-comment">
                  <div className="og-issue__who">
                    <span className="og-issue__author">{entry.author}</span>
                    <span className="og-issue__when">{relativeTime(entry.createdAt)}</span>
                  </div>
                  <MarkdownView source={entry.body} path="" repoPath={repoPath} onOpenFile={openFile} />
                </div>
              ))}
            </section>
          )}

          <div className="og-issue__composer">
            <textarea
              className="og-textarea og-issue__comment-box"
              aria-label="Write a comment"
              placeholder="Write a comment…"
              rows={3}
              value={comment}
              disabled={busy}
              onChange={(event) => setComment(event.target.value)}
            />
            <div className="og-issue__actions">
              {/* Only where what closes an issue is the service's own to do; Azure Boards names its states per process, and they are its to change. */}
              {/* Where each project names its own states, as on Azure DevOps: moved to one of those its type allows, rather than closed. */}
              {source?.moveIssueTo && issue.states && issue.states.length > 0 && (
                <select
                  className="og-input"
                  aria-label="Move to another state"
                  data-testid="issue-move-to"
                  value=""
                  disabled={busy}
                  onChange={(event) => {
                    const state = event.target.value
                    event.target.value = ''
                    if (state) {
                      const one = source.one
                      void act(`move the ${one} to ${state}`, `${one[0].toUpperCase()}${one.slice(1)} ${issue.key ?? `#${issue.number}`} moved to ${state}`, (service) => service.moveIssueTo!(ref, state))
                    }
                  }}
                >
                  <option value="">Move to…</option>
                  {issue.states.map((state) => (
                    <option key={state} value={state}>
                      {state}
                    </option>
                  ))}
                </select>
              )}
              {source?.setIssueState && (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void act(
                      issue.state === 'open' ? 'close the issue' : 'reopen the issue',
                      issue.state === 'open' ? `Issue ${issue.key ?? `#${issue.number}`} closed` : `Issue ${issue.key ?? `#${issue.number}`} reopened`,
                      (service) => service.setIssueState!(ref, issue.state === 'open' ? 'closed' : 'open'),
                    )
                  }
                >
                  {issue.state === 'open' ? 'Close issue' : 'Reopen issue'}
                </Button>
              )}
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !comment.trim()}
                data-testid="issue-comment-send"
                onClick={() =>
                  void act('add the comment', 'Comment added', (service) => service.commentOnIssue(ref, comment.trim())).then((ok) => ok && setComment(''))
                }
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
