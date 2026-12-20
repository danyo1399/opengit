import { useEffect, useMemo, useState } from 'react'
import type { TodoScanResult, TodoScanScope } from '@opengit/core'
import { ListTodo, RefreshCw } from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { Button } from '@renderer/ui/Button'
import { EmptyState, SegmentedControl, Spinner } from '@renderer/ui/Misc'
import { groupTodoMatchesByFile, splitTodoHighlight, todoDiffNavigation, todoSourceLabel } from '@renderer/util/commitChecks'
import { countLabel } from '@renderer/util/format'
import { ViewFrame } from './RepoView'

/**
 * Standalone diff-based TODO scanner over the working tree, independent of committing.
 * Inspects only added/changed lines and opens each match directly in its file diff.
 */
export function TodoScanView() {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const [scope, setScope] = useState<TodoScanScope>('all')
  const [scanSeq, setScanSeq] = useState(0)
  const [scanning, setScanning] = useState(true)
  const [result, setResult] = useState<TodoScanResult | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    setScanning(true)
    setError('')
    void api.git
      .scanWorkingTreeTodos(repoPath, { scope })
      .then((next) => {
        if (cancelled) return
        setResult(next)
        setScanning(false)
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        setError(errorMessage(cause))
        setResult(null)
        setScanning(false)
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, scope, scanSeq])

  const groups = useMemo(() => groupTodoMatchesByFile(result?.matches ?? []), [result])

  return (
    <ViewFrame
      className="og-todoscan"
      title={
        <span className="og-todoscan__title" data-testid="todo-scan-title">
          <ListTodo className="og-btn__icon" aria-hidden />
          <span>Scan changes for TODOs</span>
          {result && !scanning && (
            <span className="og-todoscan__count" data-testid="todo-scan-count">
              {result.matches.length === 0
                ? '0 TODOs'
                : `${countLabel(result.matches.length, 'TODO')}${result.truncated ? '+' : ''} in ${countLabel(groups.length, 'file')}`}
            </span>
          )}
        </span>
      }
      onBack={() => store.getState().closeView()}
      actions={
        <>
          <SegmentedControl
            label="TODO scan scope"
            value={scope}
            onChange={setScope}
            options={[
              { value: 'all', label: 'All' },
              { value: 'staged', label: 'Staged' },
              { value: 'unstaged', label: 'Unstaged' },
            ]}
          />
          <Button
            size="sm"
            icon={RefreshCw}
            disabled={scanning}
            onClick={() => setScanSeq((value) => value + 1)}
            data-testid="todo-scan-rescan"
          >
            Rescan
          </Button>
        </>
      }
    >
      <div className="og-todoscan__body" data-testid="todo-scan-view">
        {scanning && (
          <EmptyState title="Scanning changed lines…">
            <Spinner />
          </EmptyState>
        )}
        {!scanning && error && <EmptyState title="TODO scan failed">{error}</EmptyState>}
        {!scanning && !error && result && result.matches.length === 0 && (
          <EmptyState title="No TODOs found" icon={ListTodo}>
            {scope === 'staged'
              ? 'No TODO comments were found on added or changed staged lines.'
              : scope === 'unstaged'
                ? 'No TODO comments were found on added or changed unstaged lines.'
                : 'No TODO comments were found on added or changed lines in the working tree.'}
          </EmptyState>
        )}
        {!scanning && !error && result && result.matches.length > 0 && (
          <div className="og-todoscan__results" data-testid="todo-scan-results">
            {result.truncated && (
              <div className="og-todoscan__notice" role="status">
                Showing the first {result.matches.length} TODO matches on changed lines.
              </div>
            )}
            {groups.map((group) => (
              <div key={group.path} className="og-todoscan__file" data-testid="todo-scan-file" data-file={group.path}>
                <div className="og-todoscan__file-header">
                  <button
                    type="button"
                    className="og-todoscan__path mono"
                    onClick={() => store.getState().openView(todoDiffNavigation(group.matches[0]))}
                  >
                    {group.path}
                  </button>
                  <span className="og-todoscan__file-count">{countLabel(group.matches.length, 'TODO')}</span>
                </div>
                {group.matches.map((match) => {
                  const parts = splitTodoHighlight(match.text, match.column)
                  return (
                    <button
                      type="button"
                      key={`${match.source}:${match.path}:${match.line}:${match.column}`}
                      className="og-row og-todoscan__match"
                      data-testid="todo-scan-match"
                      data-file={match.path}
                      data-line={match.line}
                      data-source={match.source}
                      onClick={() => store.getState().openView(todoDiffNavigation(match))}
                    >
                      <span className="og-todoscan__line">{match.line}</span>
                      <span className="og-todoscan__source">{todoSourceLabel(match.source)}</span>
                      <span className="mono selectable og-truncate">
                        {parts.before}
                        {parts.marker && <mark className="og-todo-mark">{parts.marker}</mark>}
                        {parts.after}
                      </span>
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </ViewFrame>
  )
}
