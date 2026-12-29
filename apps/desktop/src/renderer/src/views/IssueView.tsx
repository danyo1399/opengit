/**
 * An issue read in the app: what it says, what was said about it, inline editing
 * of its title, description, labels and assignees, and branches made for it.
 * One of the repository's service, by its number; or of Jira or Trello, by what
 * each calls it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Bot, Check, ExternalLink, GitBranch, Link2, Pencil, RefreshCw, Trash2, X } from 'lucide-react'
import type { IssueDetails, IssueEditOptions, UpdateIssueInput } from '@shared/types'
import { errorMessage } from '@renderer/api/client'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { AssigneeAvatar, AssigneePicker, LabelPicker, ProviderIcon } from '@renderer/components/issues/IssueEditControls'
import { triageIssueWithAgent } from '@renderer/state/actions/agents'
import {
  getEnabledIssueWorkflowActions,
  invokeIssueWorkflowAction,
  useWorkflows,
} from '@renderer/state/workflowsStore'
import { SYSTEM_ASSIGN_ACTION_ID } from '@shared/workflows'
import { checkout } from '@renderer/state/actions/branch'
import { createBranchForIssue } from '@renderer/state/actions/github'
import { deleteIssueWithConfirm, isDeletableIssueProvider } from '@renderer/state/actions/issues'
import { copyText } from '@renderer/state/actions/repository'
import { useIssueSource, type IssueSource } from '@renderer/state/forge'
import { issueObserved, issuesChanged, issueScopeKey } from '@renderer/state/issueSync'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { toast, useUi } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { openExternalUrl } from '@renderer/util/externalLinks'
import { relativeTime } from '@renderer/util/format'
import {
  ISSUE_REFRESH_FOCUS_STALE_MS,
  issueProviderHeading,
  issueRefreshInterval,
  issueSummaryChanged,
  labelBadgeStyle,
  matchingIssueBranches,
  stableSnapshot,
} from '@renderer/util/issues'
import { shouldRefreshOnFocus } from '@renderer/util/pullRequests'
import { ViewFrame } from './RepoView'
import '../styles/issues.css'

/** What an issue's state is called, and how it is marked. */
function stateOf(issue: IssueDetails): { label: string; tone: string; barTone: string } {
  if (issue.state === 'open') {
    return { label: 'Open', tone: 'og-badge--ok', barTone: 'og-issue__status-bar--open' }
  }
  return issue.stateReason === 'not planned'
    ? { label: 'Closed as not planned', tone: 'og-badge--warning', barTone: 'og-issue__status-bar--warning' }
    : { label: 'Closed', tone: '', barTone: 'og-issue__status-bar--closed' }
}

export function IssueView({ number, issueKey: key, tracker }: { number: number; issueKey?: string; tracker?: 'jira' | 'trello' }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const branches = useRepo((state) => state.branches)
  // Where the issue is asked of: the tracker it was opened from, the repository's service otherwise.
  const source = useIssueSource(repoPath, key, tracker)
  const scope = issueScopeKey(repoPath, tracker)
  const ref = key ?? String(number)

  const [issue, setIssue] = useState<IssueDetails | null>(null)
  const [error, setError] = useState('')
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const workflowActions = useWorkflows((state) => state.actions)

  // Inline editing states
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [editingBody, setEditingBody] = useState(false)
  const [bodyDraft, setBodyDraft] = useState('')
  const [bodyTab, setBodyTab] = useState<'write' | 'preview'>('write')
  const [editingAssignees, setEditingAssignees] = useState(false)
  const [editingLabels, setEditingLabels] = useState(false)
  const [editOptions, setEditOptions] = useState<IssueEditOptions | null>(null)
  const [loadingOptions, setLoadingOptions] = useState(false)

  const mountedRef = useRef(true)
  const requestIdRef = useRef(0)
  const activeLoadsRef = useRef<Set<number>>(new Set())
  const busyRef = useRef(false)
  const editingRef = useRef(false)
  editingRef.current = editingTitle || editingBody || editingAssignees || editingLabels
  const issueRef = useRef<IssueDetails | null>(null)
  const snapshotRef = useRef('')
  const lastLoadedAtRef = useRef(0)
  const failuresRef = useRef(0)
  const timerRef = useRef<number | undefined>(undefined)
  const editOptionsCacheRef = useRef<IssueEditOptions | null>(null)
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
      if (mode === 'background' && (activeLoadsRef.current.has(requestIdRef.current) || busyRef.current || editingRef.current)) {
        scheduleNext(issueRef.current)
        return
      }
      if (mode === 'manual') {
        editOptionsCacheRef.current = null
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
    editOptionsCacheRef.current = null
    setIssue(null)
    setError('')
    setRefreshing(false)
    setEditingTitle(false)
    setEditingBody(false)
    setEditingAssignees(false)
    setEditingLabels(false)
    setEditOptions(null)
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

  // Escape cancels active inline editors without letting App.tsx close IssueView.
  useEffect(() => {
    if (!editingTitle && !editingBody && !editingAssignees && !editingLabels) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const ui = useUi.getState()
      if (ui.dialog || ui.menu) return
      event.preventDefault()
      event.stopPropagation()
      setEditingTitle(false)
      setEditingBody(false)
      setEditingAssignees(false)
      setEditingLabels(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [editingTitle, editingBody, editingAssignees, editingLabels])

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

  const updateFields = async (doing: string, done: string, input: UpdateIssueInput): Promise<boolean> => {
    if (!source?.updateIssue) return false
    return act(doing, done, (service) => service.updateIssue!(ref, input))
  }

  const ensureEditOptions = useCallback(async () => {
    if (editOptionsCacheRef.current) {
      setEditOptions(editOptionsCacheRef.current)
      return
    }
    if (!source?.issueEditOptions) return
    setLoadingOptions(true)
    try {
      const loaded = await source.issueEditOptions(ref)
      if (!mountedRef.current) return
      editOptionsCacheRef.current = loaded
      setEditOptions(loaded)
    } catch (cause) {
      if (mountedRef.current) {
        toast('error', 'Could not load options', errorMessage(cause))
      }
    } finally {
      if (mountedRef.current) setLoadingOptions(false)
    }
  }, [ref, source])

  const startEditTitle = () => {
    if (!issue) return
    setTitleDraft(issue.title)
    setEditingTitle(true)
  }

  const saveTitle = async () => {
    if (!issue) return
    const next = titleDraft.trim()
    if (!next) return
    if (next === issue.title.trim()) {
      setEditingTitle(false)
      return
    }
    const ok = await updateFields('update title', 'Title updated', { title: next })
    if (ok && mountedRef.current) setEditingTitle(false)
  }

  const startEditBody = () => {
    if (!issue) return
    setBodyDraft(issue.body)
    setBodyTab('write')
    setEditingBody(true)
  }

  const saveBody = async () => {
    if (!issue) return
    if (bodyDraft === issue.body) {
      setEditingBody(false)
      return
    }
    const ok = await updateFields('update description', 'Description updated', { body: bodyDraft })
    if (ok && mountedRef.current) setEditingBody(false)
  }

  const openAssigneesEditor = () => {
    setEditingLabels(false)
    setEditingAssignees((prev) => {
      const next = !prev
      if (next) void ensureEditOptions()
      return next
    })
  }

  const openLabelsEditor = () => {
    setEditingAssignees(false)
    setEditingLabels((prev) => {
      const next = !prev
      if (next) void ensureEditOptions()
      return next
    })
  }

  const openFile = useCallback((file: string) => store.getState().openView({ kind: 'file', path: file }), [store])
  const matchedBranches = useMemo(() => (issue ? matchingIssueBranches(branches, issue) : []), [branches, issue])

  const state = issue ? stateOf(issue) : null
  const canEdit = Boolean(source?.updateIssue)
  const canDelete = Boolean(source?.deleteIssue && isDeletableIssueProvider(source.kind))

  const handleDelete = async () => {
    if (!issue || !source?.deleteIssue || !isDeletableIssueProvider(source.kind)) return
    const provider = source.kind
    await deleteIssueWithConfirm(store, {
      issue,
      provider,
      repoPath: provider === 'jira' ? undefined : repoPath,
      runDelete: () => source.deleteIssue!(ref),
      onStart: () => {
        busyRef.current = true
        setBusy(true)
        clearTimer()
      },
      onFinish: (deleted) => {
        busyRef.current = false
        if (deleted) {
          requestIdRef.current += 1
          clearTimer()
          return
        }
        if (mountedRef.current) {
          setBusy(false)
          scheduleNext(issueRef.current)
        }
      },
    })
  }

  return (
    <ViewFrame
      className="og-issue"
      title={
        <span className="og-issue__brand">
          <ProviderIcon kind={source?.kind} />
          <span>{source ? issueProviderHeading(source.kind) : 'Issue'}</span>
        </span>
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
            <IconButton icon={Link2} label="Copy link" onClick={() => void copyText(issue.url, 'Link')} />
            <IconButton
              icon={ExternalLink}
              label={`Open on ${source?.on ?? 'the service'}`}
              onClick={() => void openExternalUrl(issue.url, 'Could not open in browser')}
            />
          </>
        )
      }
    >
      {!issue && !error && <EmptyState title="Loading…" />}
      {error && !issue && (
        <EmptyState
          title={`Issue ${key ?? `#${number}`} could not be read`}
          actions={<Button onClick={() => void load('initial')}>Try again</Button>}
        >
          {error}
        </EmptyState>
      )}
      {issue && state && (
        <div className="og-issue__layout" data-testid="issue-view">
          <article className="og-issue__main">
            <header className="og-issue__hero">
              <div className="og-issue__key" data-testid="issue-key">
                {issue.key ?? `#${issue.number}`}
              </div>

              {editingTitle ? (
                <div className="og-issue__title-edit" data-escape-layer>
                  <input
                    className="og-input og-issue__title-input"
                    type="text"
                    aria-label="Issue title"
                    data-testid="issue-title-input"
                    value={titleDraft}
                    disabled={busy}
                    onChange={(event) => setTitleDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        void saveTitle()
                      }
                    }}
                    autoFocus
                  />
                  <IconButton
                    icon={Check}
                    label="Save title"
                    accent
                    disabled={busy || !titleDraft.trim()}
                    onClick={() => void saveTitle()}
                    data-testid="issue-title-save"
                  />
                  <IconButton
                    icon={X}
                    label="Cancel editing title"
                    disabled={busy}
                    onClick={() => setEditingTitle(false)}
                    data-testid="issue-title-cancel"
                  />
                </div>
              ) : (
                <div className="og-issue__title-row">
                  <h1 className="og-issue__title selectable" data-testid="issue-title">
                    {issue.title}
                  </h1>
                  {canEdit && (
                    <IconButton
                      icon={Pencil}
                      size="sm"
                      label="Edit title"
                      disabled={busy}
                      onClick={startEditTitle}
                      data-testid="issue-edit-title"
                    />
                  )}
                </div>
              )}

              <div className="og-issue__subtitle">
                <span className={cx('og-badge og-issue__status-pill', state.tone)} data-testid="issue-state">
                  {state.label}
                </span>
                {issue.author !== 'unknown' || issue.createdAt > 0 ? (
                  <span>
                    <span className="og-issue__author">{issue.author}</span> opened this {relativeTime(issue.createdAt)}
                  </span>
                ) : (
                  issue.updatedAt > 0 && <span>Updated {relativeTime(issue.updatedAt)}</span>
                )}
              </div>
            </header>

            <section className="og-issue__section" aria-label="Description">
              <div className="og-issue__section-head">
                <h2 className="og-issue__section-title">Description</h2>
                {canEdit && !editingBody && (
                  <IconButton
                    icon={Pencil}
                    size="sm"
                    label="Edit description"
                    disabled={busy}
                    onClick={startEditBody}
                    data-testid="issue-edit-body"
                  />
                )}
              </div>

              {editingBody ? (
                <div className="og-issue__body-edit" data-escape-layer>
                  <div className="og-issue__body-edit-bar">
                    <SegmentedControl
                      label="Description editor mode"
                      value={bodyTab}
                      onChange={setBodyTab}
                      options={[
                        { value: 'write', label: 'Write' },
                        { value: 'preview', label: 'Preview' },
                      ]}
                    />
                  </div>
                  {bodyTab === 'write' ? (
                    <textarea
                      className="og-textarea og-issue__body-textarea"
                      aria-label="Edit description"
                      data-testid="issue-body-input"
                      rows={8}
                      value={bodyDraft}
                      disabled={busy}
                      onChange={(event) => setBodyDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                          event.preventDefault()
                          void saveBody()
                        }
                      }}
                      autoFocus
                    />
                  ) : (
                    <div className="og-issue__body-preview" data-testid="issue-body-preview">
                      {bodyDraft.trim() ? (
                        <MarkdownView source={bodyDraft} path="" repoPath={repoPath} onOpenFile={openFile} />
                      ) : (
                        <p className="og-muted og-issue__empty-note">Nothing to preview.</p>
                      )}
                    </div>
                  )}
                  <div className="og-issue__actions">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setEditingBody(false)}
                      data-testid="issue-body-cancel"
                    >
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy || bodyDraft === issue.body}
                      onClick={() => void saveBody()}
                      data-testid="issue-body-save"
                    >
                      Save
                    </Button>
                  </div>
                </div>
              ) : issue.body.trim() ? (
                <div className="og-issue__description">
                  <MarkdownView
                    source={issue.body}
                    // Links to files of the repository open them where this is; the rest goes to the browser.
                    path=""
                    repoPath={repoPath}
                    onOpenFile={openFile}
                  />
                </div>
              ) : (
                <p className="og-muted og-issue__empty-note">No description provided.</p>
              )}
            </section>

            <section className="og-issue__section og-issue__comments-section" aria-label="Comments">
              <div className="og-issue__section-head">
                <h2 className="og-issue__section-title">
                  Comments
                  {issue.comments.length > 0 && <span className="og-badge og-issue__count-badge">{issue.comments.length}</span>}
                </h2>
              </div>

              {/* Read as far as its text, with what was said about it left out: said so, with the service's reason. */}
              {issue.commentsUnavailable && (
                <p className="og-muted og-issue__empty-note" data-testid="issue-comments-unavailable">
                  The comments could not be read: {issue.commentsUnavailable}
                </p>
              )}

              {issue.comments.length > 0 && (
                <div className="og-issue__comment-list">
                  {issue.comments.map((entry, index) => (
                    <div key={`${entry.createdAt}:${index}`} className="og-issue__comment-card" data-testid="issue-comment">
                      <div className="og-issue__comment-head">
                        <AssigneeAvatar name={entry.author} />
                        <span className="og-issue__author">{entry.author}</span>
                        <span className="og-issue__when">{relativeTime(entry.createdAt)}</span>
                      </div>
                      <div className="og-issue__comment-body">
                        <MarkdownView source={entry.body} path="" repoPath={repoPath} onOpenFile={openFile} />
                      </div>
                    </div>
                  ))}
                </div>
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
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && comment.trim() && !busy) {
                      event.preventDefault()
                      void act('add the comment', 'Comment added', (service) => service.commentOnIssue(ref, comment.trim())).then(
                        (ok) => ok && setComment(''),
                      )
                    }
                  }}
                />
                <div className="og-issue__actions">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy || !comment.trim()}
                    data-testid="issue-comment-send"
                    onClick={() =>
                      void act('add the comment', 'Comment added', (service) => service.commentOnIssue(ref, comment.trim())).then(
                        (ok) => ok && setComment(''),
                      )
                    }
                  >
                    Comment
                  </Button>
                </div>
              </div>
            </section>
          </article>

          <aside className="og-issue__sidebar" aria-label="Issue details">
            <section className="og-issue__side-section" data-testid="issue-status-section">
              <div className="og-issue__side-head">
                <span className="og-issue__side-title">Status</span>
              </div>
              <div className={cx('og-issue__status-bar', state.barTone)}>{issue.statusName || state.label}</div>

              {/* Only where what closes an issue is the service's own to do; Azure Boards names its states per process, and they are its to change. */}
              {/* Where each project names its own states, as on Azure DevOps: moved to one of those its type allows, rather than closed. */}
              {source?.moveIssueTo && issue.states && issue.states.length > 0 && (
                <select
                  className="og-input og-issue__status-select"
                  aria-label="Move to another state"
                  data-testid="issue-move-to"
                  value=""
                  disabled={busy}
                  onChange={(event) => {
                    const nextState = event.target.value
                    event.target.value = ''
                    if (nextState) {
                      const one = source.one
                      void act(
                        `move the ${one} to ${nextState}`,
                        `${one[0].toUpperCase()}${one.slice(1)} ${issue.key ?? `#${issue.number}`} moved to ${nextState}`,
                        (service) => service.moveIssueTo!(ref, nextState),
                      )
                    }
                  }}
                >
                  <option value="">Move to…</option>
                  {issue.states.map((targetState) => (
                    <option key={targetState} value={targetState}>
                      {targetState}
                    </option>
                  ))}
                </select>
              )}

              {source?.setIssueState && (
                <Button
                  size="sm"
                  block
                  disabled={busy}
                  onClick={() =>
                    void act(
                      issue.state === 'open' ? 'close the issue' : 'reopen the issue',
                      issue.state === 'open'
                        ? `Issue ${issue.key ?? `#${issue.number}`} closed`
                        : `Issue ${issue.key ?? `#${issue.number}`} reopened`,
                      (service) => service.setIssueState!(ref, issue.state === 'open' ? 'closed' : 'open'),
                    )
                  }
                >
                  {issue.state === 'open' ? 'Close issue' : 'Reopen issue'}
                </Button>
              )}
            </section>

            <section className="og-issue__side-section" data-testid="issue-assignees">
              <div className="og-issue__side-head">
                <span className="og-issue__side-title">Assignees</span>
                {canEdit && (
                  <IconButton
                    icon={Pencil}
                    size="sm"
                    label="Edit assignees"
                    active={editingAssignees}
                    disabled={busy}
                    onClick={openAssigneesEditor}
                    data-testid="issue-edit-assignees"
                  />
                )}
              </div>

              {editingAssignees ? (
                <AssigneePicker
                  current={issue.assignees}
                  assigneeAvatars={issue.assigneeAvatars}
                  options={editOptions}
                  loading={loadingOptions}
                  busy={busy}
                  onCancel={() => setEditingAssignees(false)}
                  onSave={async (assignees) => {
                    const ok = await updateFields('update assignees', 'Assignees updated', { assignees })
                    if (ok && mountedRef.current) setEditingAssignees(false)
                  }}
                />
              ) : issue.assignees.length > 0 ? (
                <div className="og-issue__assignee-list">
                  {issue.assignees.map((person) => (
                    <div key={person} className="og-issue__assignee-row">
                      <AssigneeAvatar name={person} avatarUrl={issue.assigneeAvatars?.[person]} />
                      <span className="og-truncate selectable">{person}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="og-faint og-issue__sidebar-empty">Unassigned</div>
              )}
            </section>

            <section className="og-issue__side-section" data-testid="issue-labels">
              <div className="og-issue__side-head">
                <span className="og-issue__side-title">Labels</span>
                {canEdit && (
                  <IconButton
                    icon={Pencil}
                    size="sm"
                    label="Edit labels"
                    active={editingLabels}
                    disabled={busy}
                    onClick={openLabelsEditor}
                    data-testid="issue-edit-labels"
                  />
                )}
              </div>

              {editingLabels ? (
                <LabelPicker
                  current={issue.labels}
                  labelColors={issue.labelColors}
                  options={editOptions}
                  loading={loadingOptions}
                  busy={busy}
                  onCancel={() => setEditingLabels(false)}
                  onSave={async (labels) => {
                    const ok = await updateFields('update labels', 'Labels updated', { labels })
                    if (ok && mountedRef.current) setEditingLabels(false)
                  }}
                />
              ) : issue.labels.length > 0 ? (
                <div className="og-issue__label-list">
                  {issue.labels.map((label) => (
                    <span
                      key={label}
                      className="og-badge og-badge--accent og-issue__label-pill"
                      style={labelBadgeStyle(issue.labelColors?.[label])}
                    >
                      {label}
                    </span>
                  ))}
                </div>
              ) : (
                <div className="og-faint og-issue__sidebar-empty">No labels</div>
              )}
            </section>

            <section className="og-issue__side-section" data-testid="issue-branches">
              <div className="og-issue__side-head">
                <span className="og-issue__side-title">Branches</span>
              </div>
              {matchedBranches.length > 0 && (
                <div className="og-issue__branch-list">
                  {matchedBranches.map((branch) => (
                    <button
                      key={branch.name}
                      type="button"
                      className={cx('og-row og-issue__branch-item', branch.isCurrent && 'og-row--active')}
                      disabled={branch.isCurrent || busy}
                      data-tip={branch.isCurrent ? `${branch.name} (checked out)` : `Check out ${branch.name}`}
                      onClick={() => void checkout(store, branch.name)}
                    >
                      <GitBranch className="og-issue__branch-icon" aria-hidden />
                      <span className="og-truncate">{branch.name}</span>
                      {branch.isCurrent && <span className="og-badge og-badge--ok">current</span>}
                    </button>
                  ))}
                </div>
              )}
              <Button
                size="sm"
                block
                icon={GitBranch}
                className="og-issue__branch-btn"
                onClick={() => void createBranchForIssue(store, issue)}
                data-testid="issue-branch"
              >
                Create a branch for this issue
              </Button>
            </section>

            <div className="og-issue__side-footer">
              <Button
                size="sm"
                block
                icon={Bot}
                disabled={!source}
                onClick={() => source && void triageIssueWithAgent(store, { issue, details: issue, provider: source.kind })}
                data-testid="issue-triage-agent"
              >
                Triage with agent
              </Button>
              {getEnabledIssueWorkflowActions(workflowActions).map((action) => (
                <Button
                  key={action.id}
                  size="sm"
                  block
                  icon={Bot}
                  disabled={!source || busy}
                  onClick={() =>
                    source && void invokeIssueWorkflowAction(action.id, store, { issue, details: issue, provider: source.kind })
                  }
                  data-testid={action.id === SYSTEM_ASSIGN_ACTION_ID ? 'issue-assign-agent' : `issue-workflow-action-${action.id}`}
                >
                  {action.id === SYSTEM_ASSIGN_ACTION_ID ? 'Assign to agent' : action.name}
                </Button>
              ))}
              {canDelete && source && (
                <div className="og-issue__danger-zone">
                  <Button
                    size="sm"
                    block
                    variant="danger"
                    icon={Trash2}
                    disabled={busy}
                    onClick={() => void handleDelete()}
                    data-testid="issue-delete"
                  >
                    Delete {source.one}
                  </Button>
                </div>
              )}
            </div>
          </aside>
        </div>
      )}
    </ViewFrame>
  )
}
