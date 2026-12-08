import { useEffect, useMemo, useState } from 'react'
import type { BlameLine } from '@opengit/core'
import { api, errorMessage } from '@renderer/api/client'
import { languageForPath } from '@renderer/components/diff/highlight'
import { CodeView } from '@renderer/components/code/CodeView'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { EmptyState } from '@renderer/ui/Misc'
import { relativeTime, hueFor, shortSha } from '@renderer/util/format'
import { ViewFrame } from './RepoView'
import { DiffToolbar } from './DiffPage'
import { useNow } from './GraphView'

/** Who last changed each line of a file, and in which commit. */
export function BlameView({ path, rev }: { path: string; rev?: string }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const [blame, setBlame] = useState<BlameLine[] | null>(null)
  const [error, setError] = useState('')
  const now = useNow()

  useEffect(() => {
    let cancelled = false
    setBlame(null)
    setError('')
    api.git
      .blame(repoPath, path, rev ? { rev } : {})
      .then((result) => {
        if (!cancelled) setBlame(result)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorMessage(cause))
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, path, rev])

  // Consecutive lines from the same commit share a tint, so groups are easy to tell apart.
  const groupAt = useMemo(() => {
    let group = -1
    return blame?.map((line, index) => (index === 0 || blame[index - 1].sha !== line.sha ? ++group : group))
  }, [blame])

  const blameLines = useMemo(() => blame?.map((line) => line.text) ?? [], [blame])

  let body
  if (error) {
    body = <EmptyState title="Blame is not available">{error}</EmptyState>
  } else if (!blame) {
    body = <EmptyState title="Loading…" />
  } else if (blame.length === 0) {
    body = <EmptyState title="Nothing to blame">The file is empty or does not exist {rev ? `in ${rev}` : 'in the working tree'}.</EmptyState>
  } else {
    body = (
      <CodeView
        lines={blameLines}
        language={languageForPath(path)}
        gutterWidth="42ch"
        lineClass={(index) => (groupAt?.[index] ?? 0) % 2 === 1 ? 'og-code__line--alt' : undefined}
        gutter={(index) => {
          const line = blame[index]
          const uncommitted = /^0+$/.test(line.sha)
          return (
            <span className="og-blame" data-tip={`${line.summary}\n${line.author.name} <${line.author.email}>`}>
              {uncommitted ? (
                // Lines not committed yet belong to no commit.
                <span className="og-blame__sha og-blame__sha--plain">{shortSha(line.sha)}</span>
              ) : (
                <button
                  type="button"
                  className="og-blame__sha"
                  onClick={() => {
                    store.getState().showCommit(line.sha)
                  }}
                >
                  {shortSha(line.sha)}
                </button>
              )}
              <span className="og-blame__author" style={{ color: `hsl(${hueFor(line.author.name)} 55% 68%)` }}>
                {line.author.name}
              </span>
              <span className="og-blame__date">{relativeTime(line.authorDate, now)}</span>
            </span>
          )
        }}
      />
    )
  }

  return (
    <ViewFrame
      className="og-blameview"
      title={
        <span className="mono og-truncate" data-testid="blame-title">
          Blame {path}
          <span className="og-faint"> at {rev ? shortSha(rev) : 'working tree'}</span>
        </span>
      }
      onBack={() => store.getState().closeView()}
      actions={<DiffToolbar path={path} onOpen={(view) => store.getState().openView(view)} />}
    >
      {body}
    </ViewFrame>
  )
}
