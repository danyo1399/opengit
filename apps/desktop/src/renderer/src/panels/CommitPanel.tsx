import { useEffect, useState, type MouseEvent as ReactMouseEvent } from 'react'
import type { Commit, CommitSignature, FileDiff } from '@opengit/core'
import { Ellipsis, GitBranch, Sparkles, Tag, X } from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { DiffFileList } from '@renderer/components/diff/DiffFileList'
import { useApp } from '@renderer/state/appStore'
import { checkout, createBranch, createTag } from '@renderer/state/actions'
import { openProposal } from '@renderer/state/actions/github'
import { commitFileMenu, commitFolderMenu } from '@renderer/state/actions/fileMenus'
import { openCommitMenu } from '@renderer/state/actions/menus'
import { useForge } from '@renderer/state/forge'
import { useRepoPullRequests } from '@renderer/state/graphGitHub'
import { useRepo, useRepoStore, type CenterView } from '@renderer/state/repoStore'
import { openContextMenu } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { PullRequestPill } from '@renderer/ui/PullRequestPill'
import { fullDateTime, shortSha } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import '../styles/panels.css'

/** The badge of a commit's signature: verified, or why it is not. The details are in its tip. */
function SignatureBadge({ signature }: { signature: Extract<CommitSignature, { signed: true }> }) {
  const who = [signature.signer, signature.email].filter(Boolean).join(' ')
  const [label, detail] = (() => {
    switch (signature.validity) {
      case 'good':
        return ['Verified', `Good signature from ${who}.`]
      case 'unknown':
        return ['Unverified', 'The signature does not match anyone allowed to have signed. For SSH, that is the file of allowed signers.']
      case 'bad':
        return ['Unverified', 'The signature does not hold for the key it names.']
      case 'expired':
        return ['Expired', 'The signature was made with a key that has expired.']
      case 'revoked':
        return ['Revoked', 'The signature was made with a key that has been revoked.']
      default:
        return ['Signed', 'The signature could not be checked: the program, the key or the file of allowed signers was not found.']
    }
  })()
  return (
    <span
      className={cx('og-badge', signature.validity === 'good' && 'og-badge--ok', (signature.validity === 'bad' || signature.validity === 'revoked') && 'og-badge--danger')}
      data-testid="commit-signature"
      data-validity={signature.validity}
      data-tip={`${detail}${signature.key ? `\nKey: ${signature.key}` : ''}`}
    >
      {label}
    </span>
  )
}

/** The file of this commit that the view over the graph shows, if it shows one. */
function openFileOf(view: CenterView | null, sha: string): string | null {
  if (!view) return null
  if (view.kind === 'diff' && view.target.kind === 'commit' && view.target.sha === sha) return view.path ?? null
  if ((view.kind === 'file' || view.kind === 'blame') && view.rev === sha) return view.path
  return null
}

/**
 * A commit in the right panel: its message, metadata, actions and the files it changed. The graph
 * stays in view beside it; a file opens its diff over the graph, and closing that comes back here.
 */
export function CommitPanel({ sha }: { sha: string }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const loaded = useRepo((state) => state.commits.find((commit) => commit.sha === sha) ?? state.graphResults?.find((commit) => commit.sha === sha) ?? null)
  const branches = useRepo((state) => state.branches)
  const tags = useRepo((state) => state.tags)
  const view = useRepo((state) => state.view)
  const { ignoreWhitespace, contextLines } = useApp((state) => state.settings)
  const [fetched, setFetched] = useState<Commit | null>(null)
  const [parent, setParent] = useState(0)
  const [files, setFiles] = useState<FileDiff[] | null>(null)
  const [error, setError] = useState('')
  const [viewAll, setViewAll] = useState(false)
  const [allFiles, setAllFiles] = useState<{ sha: string; paths: string[] } | null>(null)
  const [allFilesError, setAllFilesError] = useState('')
  const [explanation, setExplanation] = useState<{ status: 'idle' | 'loading' | 'ready' | 'error'; text: string }>({ status: 'idle', text: '' })
  const [signature, setSignature] = useState<CommitSignature | null>(null)

  // Asked of git when the commit is looked at, as checking a signature runs the signing program.
  useEffect(() => {
    let cancelled = false
    setSignature(null)
    api.git.commitSignature(repoPath, sha).then(
      (result) => {
        if (!cancelled) setSignature(result)
      },
      () => {
        if (!cancelled) setSignature(null)
      },
    )
    return () => {
      cancelled = true
    }
  }, [repoPath, sha])

  // A commit reached from a tag, a link or a blame may be older than the loaded history.
  useEffect(() => {
    let cancelled = false
    if (!loaded) {
      api.git
        .commit(repoPath, sha)
        .then((commit) => {
          if (!cancelled) setFetched(commit)
        })
        .catch(() => undefined)
    }
    return () => {
      cancelled = true
    }
  }, [repoPath, sha, loaded])

  useEffect(() => {
    let cancelled = false
    setFiles(null)
    setError('')
    api.git
      .diffCommit(repoPath, sha, { parent, ignoreWhitespace, contextLines })
      .then((result) => {
        if (!cancelled) setFiles(result)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorMessage(cause))
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, sha, parent, ignoreWhitespace, contextLines])

  // Loaded on demand when "View all files" is checked, and kept for this commit while open.
  useEffect(() => {
    if (!viewAll || allFiles?.sha === sha) return
    let cancelled = false
    setAllFilesError('')
    api.git
      .listFiles(repoPath, sha)
      .then((paths) => {
        if (!cancelled) setAllFiles({ sha, paths })
      })
      .catch((cause: unknown) => {
        if (!cancelled) setAllFilesError(errorMessage(cause))
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, sha, viewAll, allFiles?.sha])

  const explain = async () => {
    setExplanation({ status: 'loading', text: '' })
    try {
      setExplanation({ status: 'ready', text: await api.ai.explainCommit(repoPath, sha) })
    } catch (cause) {
      setExplanation({ status: 'error', text: errorMessage(cause) })
    }
  }

  const commit = loaded ?? fetched
  const here = branches.filter((branch) => branch.sha === sha)
  const hereTags = tags.filter((tag) => tag.sha === sha)
  const { byBranch: pullRequests } = useRepoPullRequests()
  const forge = useForge(repoPath)
  const herePullRequests = [
    ...new Map(
      here
        .map((branch) => pullRequests.get(branch.isLocal ? branch.name : branch.shortName))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .map((item) => [item.number, item]),
    ).values(),
  ]
  const openFile = openFileOf(view, sha)

  const openDiff = (path: string) => {
    const item = files?.find((entry) => entry.path === path)
    const oldPath = item && item.oldPath !== item.path ? item.oldPath : undefined
    store.getState().openView({ kind: 'diff', target: { kind: 'commit', sha, parent: parent || undefined }, path, oldPath })
  }
  const openCommitFile = (path: string) => store.getState().openView({ kind: 'file', path, rev: sha })

  const more = (event: ReactMouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    void openCommitMenu(store, sha, { clientX: rect.left, clientY: rect.bottom + 2 }, [sha])
  }

  // Comparing with another parent shows other changes: a diff of the one before is closed.
  const compareWith = (index: number) => {
    setParent(index)
    if (openFile) store.getState().closeView()
  }

  let changes
  if (error) {
    changes = <EmptyState title="The changes could not be loaded">{error}</EmptyState>
  } else if (!files) {
    changes = <EmptyState title="Loading…" />
  } else {
    changes = (
      <DiffFileList
        files={files}
        selected={openFile}
        onSelect={openDiff}
        onFileContextMenu={(entry, event) => openContextMenu(event, commitFileMenu(store, entry))}
        onFolderContextMenu={(folderPath, entries, event) => openContextMenu(event, commitFolderMenu(store, folderPath, entries))}
        viewAll={viewAll}
        onViewAllChange={setViewAll}
        allFiles={allFiles?.sha === sha ? allFiles.paths : null}
        allFilesError={allFilesError}
        onSelectUnchanged={openCommitFile}
        emptyTitle="This commit changed no files"
      />
    )
  }

  return (
    <div className="og-side og-side--right og-commitpanel" data-testid="commit-details">
      <header className="og-commitpanel__header">
        <span className="og-commitpanel__title mono" data-testid="commit-title">
          Commit {shortSha(sha)}
          {signature?.signed && <SignatureBadge signature={signature} />}
        </span>
        <IconButton
          icon={X}
          label="Close commit"
          tip="Close (Esc)"
          size="sm"
          onClick={() => store.getState().closePanel()}
          data-testid="close-commit"
        />
      </header>

      <div className="og-commitpanel__actions">
        <Button size="sm" variant="primary" onClick={() => void checkout(store, sha)} data-testid="checkout-commit">
          <GitBranch className="og-btn__icon" aria-hidden />
          Checkout
        </Button>
        <Button size="sm" onClick={() => void createBranch(store, { sha })}>
          <GitBranch className="og-btn__icon" aria-hidden />
          Branch
        </Button>
        <Button size="sm" onClick={() => void createTag(store, { sha })}>
          <Tag className="og-btn__icon" aria-hidden />
          Tag
        </Button>
        <Button size="sm" icon={Sparkles} onClick={() => void explain()} disabled={explanation.status === 'loading'} data-testid="explain-commit">
          {explanation.status === 'loading' ? 'Explaining…' : 'Explain'}
        </Button>
        {/* Revert, cherry-pick, rebase and the rest are in this menu. */}
        <Button size="sm" icon={Ellipsis} aria-label="More commit actions" onClick={more} data-testid="commit-more" />
      </div>

      {commit && (
        <section className="og-commitinfo og-commitpanel__info selectable" data-testid="commit-info">
          <pre className="og-commitinfo__message">{commit.message}</pre>
          <div className="og-commitinfo__meta">
            <span>
              {commit.author.name} &lt;{commit.author.email}&gt;
            </span>
            <span>{fullDateTime(commit.authorDate)}</span>
            {commit.committer.email !== commit.author.email && <span>Committed by {commit.committer.name}</span>}
          </div>
          <div className="og-commitinfo__refs">
            {here.map((branch) => (
              <span key={branch.name} className="og-commitinfo__ref">
                {branch.name}
              </span>
            ))}
            {herePullRequests.map((pr) => (
              <PullRequestPill
                key={pr.number}
                pullRequest={pr}
                testId={`commit-pr-${pr.number}`}
                onClick={() => openProposal(store, pr, forge)}
              />
            ))}
            {hereTags.map((tag) => (
              <span key={tag.name} className="og-commitinfo__ref og-commitinfo__ref--tag">
                {tag.name}
              </span>
            ))}
            {commit.parents.length > 0 && (
              <span className="og-commitinfo__parents">
                {commit.parents.length === 1 ? 'Parent' : 'Parents'}:{' '}
                {commit.parents.map((parentSha) => (
                  <button key={parentSha} type="button" className="og-link mono" onClick={() => store.getState().showCommit(parentSha)}>
                    {shortSha(parentSha)}
                  </button>
                ))}
              </span>
            )}
          </div>
        </section>
      )}

      {explanation.status !== 'idle' && (
        <section className="og-explain og-commitpanel__explain" data-testid="commit-explanation">
          {explanation.status === 'loading' ? (
            <span className="og-muted">Explaining this commit…</span>
          ) : explanation.status === 'error' ? (
            <span className="og-danger">{explanation.text}</span>
          ) : (
            <span className="selectable og-explain__text">{explanation.text}</span>
          )}
        </section>
      )}

      {commit && commit.parents.length > 1 && (
        <div className="og-commitpanel__compare">
          <span className="og-muted">Compare with</span>
          <SegmentedControl
            label="Parent to compare with"
            value={String(parent)}
            onChange={(value) => compareWith(Number(value))}
            options={commit.parents.map((parentSha, index) => ({ value: String(index), label: `${index + 1} · ${shortSha(parentSha)}` }))}
          />
        </div>
      )}

      <div className="og-commitpanel__changes">{changes}</div>
    </div>
  )
}
