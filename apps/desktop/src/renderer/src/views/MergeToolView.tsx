import { useEffect, useRef, useState } from 'react'
import type { FileChange, MergeStages } from '@opengit/core'
import { Circle, CircleCheck } from 'lucide-react'
import { isAiConfigured } from '@shared/settings'
import { api, errorMessage } from '@renderer/api/client'
import { MergeTool } from '@renderer/components/merge/MergeTool'
import { sameStages } from '@renderer/components/merge/mergeState'
import { abortOperation } from '@renderer/state/actions/operations'
import { useApp } from '@renderer/state/appStore'
import { currentBranch } from '@renderer/state/actions'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { EmptyState, Spinner } from '@renderer/ui/Misc'
import { ViewFrame } from './RepoView'
import { shortSha } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'

const NO_FILES: FileChange[] = []

/** Resolve the conflicts of a merge, rebase, cherry-pick or revert, one file at a time. */
export function MergeToolView({ path }: { path?: string }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const status = useRepo((state) => state.status)
  const operation = useRepo((state) => state.operation)
  const branches = useRepo((state) => state.branches)
  const conflicted = status?.files.filter((file) => file.conflicted) ?? NO_FILES
  const conflictedPaths = conflicted.map((file) => file.path).join('\n')

  // Files stay listed after they are resolved, so the user sees the progress.
  const [listed, setListed] = useState<readonly string[]>(path ? [path] : [])
  const [selected, setSelected] = useState<string | null>(path ?? null)
  const [stages, setStages] = useState<MergeStages | null>(null)
  const [error, setError] = useState('')
  // A resolution proposed by the configured AI model, where one is configured: in the result for the user to read, edit and save.
  const aiConfigured = useApp((state) => isAiConfigured(state.settings.ai))
  const [suggestion, setSuggestion] = useState<{ text: string; nonce: number } | null>(null)
  const [suggesting, setSuggesting] = useState(false)

  useEffect(() => {
    setListed((current) => {
      const missing = conflictedPaths.split('\n').filter((item) => item && !current.includes(item))
      return missing.length > 0 ? [...current, ...missing] : current
    })
  }, [conflictedPaths])

  const current = selected ?? listed.find((item) => conflicted.some((file) => file.path === item)) ?? listed[0] ?? null
  const isConflicted = current ? conflicted.some((file) => file.path === current) : false
  const targetKey = current && isConflicted ? `${repoPath}\0${current}` : null
  const loadedKey = useRef<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const sameFile = loadedKey.current !== null && loadedKey.current === targetKey
    if (!sameFile) {
      loadedKey.current = targetKey
      setStages(null)
      setError('')
      // What was proposed for another file is not proposed for this one.
      setSuggestion(null)
    }
    if (!current || !isConflicted) return
    api.git.mergeStages(repoPath, current).then(
      (result) => {
        if (cancelled) return
        setError('')
        setStages((prev) => (sameFile && sameStages(prev, result) ? prev : result))
      },
      (cause: unknown) => {
        if (!cancelled) setError(errorMessage(cause))
      },
    )
    return () => {
      cancelled = true
    }
  }, [repoPath, current, isConflicted, status, targetKey])

  // "Theirs" is named after the branch or commit being merged in; with no operation in progress
  // the other side is the saved change that conflicted as it was applied again.
  const theirs = (() => {
    if (!operation) return 'stashed changes'
    const head = operation.type === 'rebase' ? (operation.stoppedSha ?? operation.onto) : operation.heads[0]
    const branch = branches.find((item) => item.sha === head && !item.isCurrent)?.name
    return branch ?? shortSha(head)
  })()

  const advance = () => {
    const stillConflicted = store.getState().status?.files.filter((file) => file.conflicted) ?? []
    const next = stillConflicted.find((file) => file.path !== current)
    if (next) {
      setSelected(next.path)
      return
    }
    // That was the last one: leave the merge tool and tell the user how to finish.
    store.getState().closeView()
    if (operation && operation.type !== 'merge') toast('success', 'All conflicts resolved', `Continue the ${operation.type} when you are ready.`)
    else toast('success', 'All conflicts resolved', 'Review the staged files, then commit.')
  }

  const save = async (content: string) => {
    if (!current) return
    await api.git.resolveConflict(repoPath, current, content)
    await store.getState().refresh('worktree')
    advance()
  }

  const takeSide = async (side: 'ours' | 'theirs' | 'base') => {
    if (!current) return
    await api.git.takeConflictSide(repoPath, current, side)
    await store.getState().refresh('worktree')
    advance()
  }

  const suggest = async () => {
    if (!current) return
    setSuggesting(true)
    try {
      const text = await api.ai.resolveConflict(repoPath, current)
      setSuggestion({ text, nonce: Date.now() })
    } catch (cause) {
      toast('error', 'Could not suggest a resolution', errorMessage(cause))
    } finally {
      setSuggesting(false)
    }
  }

  const resolvedCount = listed.filter((item) => !conflicted.some((file) => file.path === item)).length
  const idle = !operation && conflicted.length === 0
  const pendingSave = async (content: string) => {
    try {
      await save(content)
    } catch (cause) {
      throw new Error(errorMessage(cause))
    }
  }

  let body
  if (idle) {
    body = <EmptyState title="Nothing to resolve">No merge, rebase, cherry-pick or revert is in progress.</EmptyState>
  } else if (!current) {
    body = <EmptyState title="No conflicted files" />
  } else if (!isConflicted) {
    body = <EmptyState title={`${current} is resolved`} icon={CircleCheck}>Pick another file on the left, or go back.</EmptyState>
  } else if (error) {
    body = <EmptyState title="The file could not be loaded">{error}</EmptyState>
  } else if (!stages) {
    body = <Spinner />
  } else {
    // Aborting ends the operation, and the graph takes over again. With nothing in progress,
    // as after saved changes conflicted, leaving is only going back.
    const leave = async () => {
      if (!operation) {
        store.getState().closeView()
        return
      }
      await abortOperation(store)
      if (!store.getState().operation) store.getState().closeView()
    }
    body = <MergeTool key={current} suggestion={suggestion} onSuggest={aiConfigured ? () => void suggest() : undefined} suggesting={suggesting} path={current} stages={stages} labels={{ ours: currentBranch(store) ?? 'ours', theirs }} onCancel={leave} cancelLabel={operation ? 'Abort' : 'Back'} onSave={pendingSave} onTakeSide={(side) => takeSide(side)} />
  }

  return (
    <ViewFrame
      className="og-mergeview"
      title={
        <span className="mono og-truncate" data-testid="merge-title">
          {current ? `Resolve conflicts in ${current}` : 'Resolve conflicts'}
        </span>
      }
      onBack={() => store.getState().closeView()}
      aside={
        listed.length > 0 ? (
          <div className="og-mergeview__files" data-testid="conflict-list">
            <div className="og-difflist__header">
              <span>
                {resolvedCount} of {listed.length} resolved
              </span>
            </div>
            {listed.map((item) => {
              const done = !conflicted.some((file) => file.path === item)
              return (
                <button
                  type="button"
                  key={item}
                  className={cx('og-row', item === current && 'og-row--active')}
                  onClick={() => setSelected(item)}
                >
                  {done ? <CircleCheck className="og-status-icon og-status-icon--added" aria-label="Resolved" /> : <Circle className="og-status-icon og-status-icon--conflicted" aria-label="Conflicted" />}
                  <span className="og-truncate">{item}</span>
                </button>
              )
            })}
          </div>
        ) : undefined
      }
    >
      {body}
    </ViewFrame>
  )
}
