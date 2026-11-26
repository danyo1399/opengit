/** The commits that changed a file, newest first. Clicking one shows its diff for the file. */
import { useEffect, useState } from 'react'
import type { Commit } from '@opengit/core'
import { api, errorMessage } from '@renderer/api/client'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { EmptyState } from '@renderer/ui/Misc'
import { ViewFrame } from './RepoView'
import { relativeTime, shortSha } from '@renderer/util/format'
import { useNow } from './GraphView'

export function FileHistoryView({ path }: { path: string }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const [commits, setCommits] = useState<Commit[] | null>(null)
  const [error, setError] = useState('')
  const now = useNow()

  useEffect(() => {
    let cancelled = false
    setCommits(null)
    setError('')
    api.git
      .fileHistory(repoPath, path, { limit: 500 })
      .then(
        (result) => {
          if (!cancelled) setCommits(result)
        },
        (cause: unknown) => {
          if (!cancelled) setError(errorMessage(cause))
        },
      )
    return () => {
      cancelled = true
    }
  }, [repoPath, path])

  return (
    <ViewFrame
      title={
        <span className="mono og-truncate" data-testid="history-title">
          History of {path}
        </span>
      }
      onBack={() => store.getState().closeView()}
    >
      {error && <EmptyState title="The history could not be loaded">{error}</EmptyState>}
      {!error && !commits && <EmptyState title="Loading…" />}
      {commits && commits.length === 0 && <EmptyState title="No history">This file has no commits in the loaded history.</EmptyState>}
      {commits && commits.length > 0 && (
        <div className="og-history" data-testid="file-history">
          {commits.map((commit) => (
            <button
              type="button"
              key={commit.sha}
              className="og-row og-history__row"
              onClick={() => {
                // The commit shows in the right panel too, as one picked in the graph does.
                store.getState().inspect(commit.sha)
                store.getState().openView({
                  kind: 'diff',
                  target: { kind: 'commit', sha: commit.sha },
                  path,
                  title: `${shortSha(commit.sha)} — ${path}`,
                })
              }}
            >
              <span className="og-history__sha mono">{shortSha(commit.sha)}</span>
              <span className="og-row__label og-truncate">{commit.summary}</span>
              <span className="og-history__author">{commit.author.name}</span>
              <span className="og-history__date">{relativeTime(commit.authorDate, now)}</span>
            </button>
          ))}
        </div>
      )}
    </ViewFrame>
  )
}
