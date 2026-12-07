import { useEffect, useMemo, useState } from 'react'
import type { Commit, FileDiff } from '@opengit/core'
import { Copy, X } from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { DiffFileList } from '@renderer/components/diff/DiffFileList'
import { commitFileMenu, commitFolderMenu } from '@renderer/state/actions/fileMenus'
import { copyText } from '@renderer/state/actions/repository'
import { useApp } from '@renderer/state/appStore'
import { useAuthorAvatars } from '@renderer/state/graphGitHub'
import { useRepo, useRepoStore, type DiffTarget } from '@renderer/state/repoStore'
import { openContextMenu } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { EmptyState } from '@renderer/ui/Misc'
import { orderCommitShas } from '@renderer/util/commits'
import { fullDateTime, hueFor, initials, shortSha } from '@renderer/util/format'
import '../styles/panels.css'

/** Git's empty tree: what a root commit's changes are compared with. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** The first line of a commit's message. */
function summaryOf(commit: Commit): string {
  return commit.message.split('\n', 1)[0]
}

function AuthorAvatar({ commit, url }: { commit: Commit; url: string | null | undefined }) {
  if (url) return <img className="og-multicommit__avatar" src={url} alt="" aria-hidden />
  return (
    <span className="og-multicommit__avatar" style={{ background: `hsl(${hueFor(commit.author.name)} 45% 42%)` }} aria-hidden>
      {initials(commit.author.name)}
    </span>
  )
}

/**
 * Several selected commits in the right panel: the commits, newest first, and the
 * files changed across them: the diff from the oldest one's parent to the newest one.
 */
export function MultiCommitPanel({ shas }: { shas: readonly string[] }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const history = useRepo((state) => state.graphResults ?? state.commits)
  const view = useRepo((state) => state.view)
  const { ignoreWhitespace, contextLines } = useApp((state) => state.settings)
  const [files, setFiles] = useState<FileDiff[] | null>(null)
  const [error, setError] = useState('')

  // Newest first, in the order the graph shows them. Only loaded commits can be selected.
  const commits = useMemo(() => {
    const wanted = new Set(shas)
    return history.filter((commit) => wanted.has(commit.sha))
  }, [history, shas])
  const avatars = useAuthorAvatars(repoPath, commits, true)

  const newest = commits[0]
  const oldest = commits[commits.length - 1]
  const from = oldest ? (oldest.parents[0] ?? EMPTY_TREE) : null
  const to = newest?.sha ?? null
  // Contiguous when each commit's first parent is the next one selected: otherwise the diff also
  // holds the changes of the commits between them that are not selected.
  const contiguous = commits.every((commit, index) => index === commits.length - 1 || commit.parents[0] === commits[index + 1].sha)

  useEffect(() => {
    if (!from || !to) return
    let cancelled = false
    setFiles(null)
    setError('')
    api.git
      .diffBetween(repoPath, from, to, { ignoreWhitespace, contextLines })
      .then((result) => {
        if (!cancelled) setFiles(result)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorMessage(cause))
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, from, to, ignoreWhitespace, contextLines])

  const target: DiffTarget | null =
    from && to ? { kind: 'range', from, to, title: `Changes in ${commits.length} commits (${shortSha(oldest.sha)}…${shortSha(to)})` } : null
  const openFile =
    view?.kind === 'diff' && view.target.kind === 'range' && target && view.target.from === target.from && view.target.to === target.to
      ? (view.path ?? null)
      : null
  const openDiff = (path: string) => {
    if (!target) return
    const item = files?.find((entry) => entry.path === path)
    const oldPath = item && item.oldPath !== item.path ? item.oldPath : undefined
    store.getState().openView({ kind: 'diff', target, path, oldPath })
  }

  let changes
  if (error) {
    changes = <EmptyState title="The changes could not be loaded">{error}</EmptyState>
  } else if (!files) {
    changes = <EmptyState title="Loading…" />
  } else if (files.length === 0) {
    changes = <EmptyState title="These commits changed no files" />
  } else {
    changes = (
      <DiffFileList
        files={files}
        selected={openFile}
        onSelect={openDiff}
        onFileContextMenu={(entry, event) => openContextMenu(event, commitFileMenu(store, entry))}
        onFolderContextMenu={(folderPath, entries, event) => openContextMenu(event, commitFolderMenu(store, folderPath, entries))}
      />
    )
  }

  const orderedShas = useMemo(() => orderCommitShas(history, shas), [history, shas])

  return (
    <div className="og-side og-side--right og-commitpanel og-multicommit" data-testid="multi-commit-details">
      <header className="og-commitpanel__header">
        <span className="og-commitpanel__title" data-testid="multi-commit-title">
          {shas.length} commits selected
        </span>
        <IconButton
          icon={Copy}
          label="Copy commit shas"
          tip={`Copy ${orderedShas.length} commit shas`}
          size="sm"
          onClick={() => void copyText(orderedShas.join('\n'), `${orderedShas.length} commit shas`)}
          data-testid="multi-commit-copy-shas"
        />
        <IconButton icon={X} label="Close commits" tip="Close (Esc)" size="sm" onClick={() => store.getState().closePanel()} />
      </header>

      <section className="og-multicommit__list" aria-label="Selected commits">
        {commits.map((commit) => (
          <button
            key={commit.sha}
            type="button"
            className="og-multicommit__card"
            data-testid="multi-commit-card"
            data-sha={commit.sha}
            title="Show only this commit"
            onClick={() => store.getState().showCommit(commit.sha)}
          >
            <AuthorAvatar commit={commit} url={avatars.get(commit.author.email.toLowerCase())} />
            <span className="og-multicommit__text">
              <span className="og-multicommit__summary">{summaryOf(commit)}</span>
              <span className="og-multicommit__meta">
                {fullDateTime(commit.authorDate)} by {commit.author.name}
              </span>
            </span>
            <span className="og-multicommit__sha mono">{shortSha(commit.sha, 6)}</span>
          </button>
        ))}
      </section>

      {!contiguous && (
        <div className="og-commitpanel__compare og-muted" data-testid="multi-commit-gap">
          The commits are not consecutive: the changes of the commits between them are included.
        </div>
      )}

      <div className="og-commitpanel__changes">{changes}</div>
    </div>
  )
}
